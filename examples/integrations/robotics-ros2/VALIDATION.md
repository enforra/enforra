# Robotics POC acceptance evidence

Development run, 17 December 2026. All ROS endpoints were synthetic or simulation-only.

| Check                                         | Result                                                                                               |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| In-memory original demo                       | Passed, one permitted movement                                                                       |
| Python robotics test suite                    | 87 passed                                                                                            |
| Python SDK tests                              | 20 passed                                                                                            |
| Repository `pnpm verify:oss` (pnpm 9.15.4)    | Passed; 215 TypeScript tests plus builds, formatting, lint and configured demos                      |
| `pnpm policy:test:all`                        | Passed, no failed cases                                                                              |
| Browser operator console                      | Passed, seven interactions via real isolated agent IPC and a genuine ROS action server               |
| Real ROS transport without DDS security       | Passed, exactly two synthetic-controller goals                                                       |
| Signed SROS2/DDS access control               | Passed, exactly two synthetic-controller goals, all three limited-identity endpoint creations denied |
| Unauthenticated DDS participant               | Passed, secured action server unavailable                                                            |
| Real Gazebo robot navigation                  | Not passed: upstream bridge ABI mismatch and host network interface enumeration denied               |
| Existing hosted Enforra dashboard integration | Not implemented; local console only                                                                  |
| Physical robot / certification                | Not tested; explicitly out of scope                                                                  |

## Reproduction

Run the Python and pnpm commands in the README and the two ROS lab scripts. The transport-only run
and secure run are separate tests; the secure run must never fall back to transport without security.

Observed real controller goals in both ROS runs:

```json
[
  { "x": 1.0, "y": 0.5 },
  { "x": 2.0, "y": 1.0 }
]
```

The first represents loading delivery and the second an approved maintenance request.
Restricted navigation and duplicate approval did not produce additional controller goals.

Observed secure lab probe result:

```text
navigation: denied_at_creation
velocity: denied_at_creation
service: denied_at_creation
UNAUTHENTICATED_PARTICIPANT: secured action server unavailable
```

The browser walkthrough used the **transport-only** synthetic ROS endpoint and exercised the
actual local dashboard and Linux agent boundary. The signed DDS test was run separately.

## Environment notes

- The development host was Debian Linux x86-64, without system ROS or Docker. ROS Jazzy, Nav2,
  Gazebo and SROS2 were installed into an isolated temporary RoboStack/conda-forge environment.
- The packaged Fast DDS omitted security. The lab therefore built official Fast DDS 2.14.7 with
  `SECURITY=ON`, and the matching upstream ROS `rmw_fastrtps` 8.4.4 using those secure headers and
  libraries, with a local dynamic-library overlay. No third-party source or binary is bundled
  in Enforra. The lab adjusted the upstream SROS2 curve constructor from the class to an instance
  for compatibility with the installed cryptography API; this did not change the curve, keys,
  policy generation or verification. Use a supported, security-enabled ROS distribution on
  the target host rather than assuming a RoboStack build has DDS security.
- Gazebo failed even after configuring a loopback IP: host networking operations were denied and
  the packaged ROS-Gazebo bridge depended on an incompatible Abseil library. No host security
  restriction was bypassed. Re-run with an official compatible Jazzy/Gazebo installation in a
  permissive simulation-only environment.
- The limited credential probe verified the synthetic controller's navigation action, one raw
  velocity publisher, and one unrelated service client. It is not an exhaustive penetration test of
  Nav2, ROS or vendor robot controllers. Trusted files and private CA material must be
  protected in production; the ephemeral lab runs under one trusted OS user.

No core SDK, cloud, package publication, staging or production changes were made.

## 3D warehouse follow-up

The new WebGL warehouse was exercised through a browser connected to the authenticated
dashboard and signed ROS 2 gateway. The synthetic controller's goal count after delivery,
restricted entry, pending maintenance, approval, velocity request, another maintenance request
and denial was respectively **1, 1, 1, 2, 2, 2, 2**. The limited-identity probe separately
reported all three endpoint creations denied. The original transport-only walkthrough is
distinct from this run. The new film replays results with rendered motion and edited timing.
The assignment of a scripted request to a simulated robot is illustrative. Gazebo and hardware
remain unverified.

## Live simulation run

The new edge.py path used the local quantized MiniLM encoder, the ROS 2 Jazzy Nav2 planner
server (NavFn A\*), and a separate MuJoCo planar physics controller. The headless acceptance
run produced 406 simulation samples and two completed jobs. Measured endpoints in metres were
(-5.000, 1.972) at simulation time 5.37 s and (4.966, 2.012) at 20.07 s. No simulated
contacts were observed. The same work order rejected restricted entry and a change to
maintenance. A fresh, matching maintenance order required explicit review. Paused dispatch
prevented another loading job. The interactive browser test also revoked an outstanding
approval by pausing, then required a new request. The recorded browser session is edited
for timing. It is distinct from the earlier motion replay and synthetic action-server tests.

Local graph discovery recognized ComputePathToPose as planning only. RMF and VDA imports
used fixtures. Cloud integration was checked against test doubles. No customer network,
physical robot, cloud tenant, or production deployment was exercised.
