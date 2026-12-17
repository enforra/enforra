# Experimental robotics action governance POC

Use Enforra's existing local Python SDK to evaluate high-level robot missions before the
application dispatches them. This is a simulation-only integration example, not an official ROS 2
integration or a safety-rated controller. No changes to the core SDK, cloud, or policy engine.

```mermaid
flowchart LR
  A[Agent request] --> B[Application gateway]
  B --> C[Enforra policy + local audit]
  C -->|allow / log_only| D[Simulator or Nav2 action client]
  C -->|block / require_approval| E[No backend callback]
```

## Run without ROS or hardware

From the repository root with Python 3.10+:

```sh
python3 -m pip install -e 'packages/sdk-python[dev]'
cd examples/integrations/robotics-ros2
python3 demo.py
python3 -m pytest -q
```

No LLM, API key, internet access at runtime, or special simulator is required for the in-memory
backend. The scripted requests represent an agent's proposed actions. The SDK writes a local JSONL
decision/dispatch audit to `.enforra/robotics-demo.jsonl` (override with `--audit`).

| Request                         | Expected decision | Backend callback |
| ------------------------------- | ----------------- | ---------------- |
| Navigate to loading zone        | allow             | Yes              |
| Navigate to restricted zone     | block             | No               |
| Navigate to maintenance bay     | require_approval  | No               |
| Direct velocity command request | block             | No               |
| Request with forged approval    | block             | No               |
| Read simulated status           | log_only          | Yes (read-only)  |

`require_approval` is a pending result only, and never dispatches. This POC deliberately does not
implement approval authentication or resumption; an authenticated, action-bound, expiring,
single-use approval flow must be designed before it can resume any operation.

## Optional ROS 2 / Gazebo adapter (experimental)

The same gateway can dispatch a `nav2_msgs/action/NavigateToPose` goal to Nav2 running in a
Gazebo simulation. The operator configures the one allowed waypoint in the simulated map;
the request provides only a named destination, not an arbitrary pose.

Use a dedicated machine or VM with **no physical robots connected**, ROS 2 Jazzy and the matching
Nav2/Gazebo packages. Follow the [Nav2 simulator quickstart](https://docs.nav2.org/).
Install the SDK using the preceding instructions in an environment where the ROS Python packages
are also importable (use the system ROS Python interpreter). With ROS sourced, in every terminal:

```sh
export ROS_DOMAIN_ID=77
export ROS_LOCALHOST_ONLY=1
```

Start the Nav2 bringup simulation as documented, initialize its pose and wait until Nav2 is active.
Inspect the simulated map in RViz and choose an unobstructed loading-zone coordinate. For example,
if (1.0, 0.5) is valid in your simulated map, run from this example directory:

```sh
python3 demo.py --gazebo --loading-x 1.0 --loading-y 0.5
```

The adapter checks for an available action server and distinguishes rejected, timed-out and
unsuccessful goals from successful arrival. It never retries a goal on timeout, and cancellation
after a result timeout is best-effort, not evidence of a protective stop. Its status is the last
confirmed destination, not live position. The ROS adapter has mock transport contract tests;
real Gazebo execution requires a ROS-enabled host and is not verified by the offline test suite.

## Boundary and limitations

- The Python application owns the callback and the SDK enforces policy before invoking it.
  Unknown requests, raw coordinates, extra fields, and caller-supplied approval or identity are
  rejected. A missing/invalid policy or failed initial audit write prevents dispatch.
- This is a trusted application boundary, **not** containment of an arbitrary ROS node. A process
  that can import the backend, change the policy, or access controller endpoints directly can bypass
  this example. Domain and localhost settings reduce discovery scope; they are not access controls.
- A deployed integration needs isolated gateway credentials, enforced ROS 2/DDS security enclaves
  restricting controller actions/topics/services to authorized identities, protected policy and audit
  storage, authenticated agent identity and trusted robot state. Validate direct DDS and alternative
  route bypasses independently. See [ROS 2 access control policies](https://design.ros2.org/articles/ros2_access_control_policies.html).
- Destination authorization is not path/geofence enforcement: an approved goal might produce a path
  through a restricted area. Motion safety, hardware limits, real-time control, independent
  emergency stops and protective systems remain the robot system's responsibility.
- Continuous motor commands and foundation models that produce motion trajectories directly are
  outside this POC. Do not connect it to a real robot or present it as safety certification.
- The audit is the existing SDK's local JSONL, not a tamper-proof record or proof of physical movement.

The only extra runtime dependencies for the optional adapter are supplied by ROS 2 itself; the
offline demo uses the existing SDK and standard library. No package versions are published.
