"""MuJoCo planar AMR. No actuators outside this process."""

import math
from threading import Lock
from time import monotonic, sleep

from planner import OBSTACLES, STATIONS

RADIUS = 0.5


def clear(point):
    x, y = point
    return (
        abs(x) < 7.5
        and abs(y) < 4.5
        and all(
            math.hypot(x - max(left, min(right, x)), y - max(bottom, min(top, y)))
            > RADIUS
            for left, right, bottom, top in OBSTACLES
        )
    )


def validate(path, start, end):
    if not 1 <= len(path) <= 2000 or math.dist(path[-1], end) > 0.06:
        raise ValueError("Invalid endpoint")
    prev = start
    for point in path:
        if not clear(point) or math.dist(prev, point) > 0.25:
            raise ValueError("Invalid route")
        prev = point


class Physics:
    def __init__(self, planner, realtime=True):
        import mujoco as mj

        self.mj, self.planner, self.realtime = mj, planner, realtime
        walls = "".join(
            f'<geom type="box" pos="{(l + r) / 2} {(b + t) / 2} .3" size="{(r - l) / 2} {(t - b) / 2} .3"/>'
            for l, r, b, t in OBSTACLES
        )
        self.model = mj.MjModel.from_xml_string(f"""
        <mujoco><option timestep=".005" integrator="implicitfast"/>
          <worldbody>{walls}<body pos="0 0 .2">
            <joint type="slide" axis="1 0 0" name="x" damping="5"/>
            <joint type="slide" axis="0 1 0" name="y" damping="5"/>
            <joint type="hinge" axis="0 0 1" name="yaw" damping="1"/>
            <geom type="cylinder" size="{RADIUS} .18" mass="42"/>
          </body></worldbody>
          <actuator>
            <motor joint="x" ctrlrange="-80 80"/>
            <motor joint="y" ctrlrange="-80 80"/>
            <motor joint="yaw" ctrlrange="-22 22"/>
          </actuator>
        </mujoco>""")
        self.data = mj.MjData(self.model)
        self.data.qpos[:] = [-5.0, -3.0, math.pi / 2]
        self.lock = Lock()
        self.samples = []
        self.publish("idle", [], None)

    def publish(self, phase, path, target):
        d = self.data
        with self.lock:
            pose = list(map(float, d.qpos))
            self.snapshot = dict(
                phase=phase,
                target=target,
                pose=pose,
                sim_time=round(d.time, 3),
                speed=round(math.hypot(*d.qvel[:2]), 3),
                path=path,
                contacts=d.ncon,
                sample=len(self.samples),
            )
            self.samples.append([round(d.time, 3), *pose, self.snapshot["speed"]])
            if len(self.samples) > 10000:
                del self.samples[:5000]

    def status(self):
        with self.lock:
            return self.snapshot.copy()

    def navigate(self, name):
        endpoint = STATIONS[name]
        start = tuple(self.data.qpos[:2])
        self.publish("planning", [], name)
        try:
            path = self.planner.route(start, name)
            validate(path, start, endpoint)
            self.follow(path, endpoint, name)
            return self.status()
        except Exception:
            self.publish("fault", [], name)
            raise

    def follow(self, path, endpoint, name):
        d = self.data
        cursor = 0
        then = monotonic()
        for frame in range(900):
            for _ in range(10):
                x, y, yaw = map(float, d.qpos)
                if not clear((x, y)) or d.ncon or not math.isfinite(yaw):
                    raise RuntimeError("Simulation envelope violation")
                vx, vy, turn = d.qvel
                gap = math.dist((x, y), endpoint)
                if gap < 0.065 and math.hypot(vx, vy) < 0.045 and abs(turn) < 0.09:
                    d.ctrl[:] = 0.0
                    self.publish("arrived", path, name)
                    return
                while cursor < len(path) - 1 and math.dist((x, y), path[cursor]) < 0.37:
                    cursor += 1
                px, py = path[cursor]
                a = math.atan2(py - y, px - x) - yaw
                err = math.atan2(math.sin(a), math.cos(a)) if gap > 0.10 else 0.0
                speed = (
                    min(1.12, 2 * gap) * max(0.0, math.cos(err)) ** 4
                    if gap > 0.055
                    else 0.0
                )
                d.ctrl[:] = [
                    260 * (speed * math.cos(yaw) - vx),
                    260 * (speed * math.sin(yaw) - vy),
                    28 * (max(-2.0, min(2.0, 4 * err)) - turn),
                ]
                self.mj.mj_step(self.model, d)
            self.publish("moving", path, name)
            if self.realtime:
                sleep(max(0, then + (frame + 1) * 0.05 - monotonic()))
        raise TimeoutError("Simulation deadline")
