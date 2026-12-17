# Experimental robotics action governance

For live, model-driven navigation see [the Nav2 and MuJoCo pilot guide](PILOT.md).
Run `python edge.py --check` after setup, or `python edge.py` to use the /live operator view.
The earlier /warehouse example below animates completed commands separately.

Enforra's existing local Python SDK evaluates high-level simulated robot missions before
dispatch. The example contains an in-memory backend, a real ROS 2 NavigateToPose transport lab,
an optional Gazebo/Nav2 adapter, a Linux agent isolation harness, and a local operator console.
It is not an official ROS 2 integration, a cloud deployment, or a safety-rated robot controller.

```mermaid
flowchart LR
  A[Agent in isolated Linux process] -->|bounded JSON| B[Trusted gateway]
  B --> C[Enforra policy + audit]
  C -->|allow / log_only| D[Simulated controller]
  C -->|require_approval| E[Authenticated local operator]
  E -->|fresh action-bound approval| C
  C -->|block| F[No callback]
```

## Run the offline demo

From the repository root with Python 3.10+:

```sh
python3 -m pip install -e 'packages/sdk-python[dev]'
cd examples/integrations/robotics-ros2
python3 demo.py
python3 -m pytest -q
```

The original scripted demo uses the in-memory simulator; the test suite and operator
console additionally require Linux, `unshare`, bubblewrap with `--disable-userns`, enabled user
and network namespaces, and the standard Debian-style system Python layout. Unsupported hosts fail
closed rather than silently running the agent outside the sandbox.

No LLM, API key, internet access at runtime, or robot hardware is required. The SDK appends
decision and dispatch records to local JSONL (`--audit` overrides the destination).

| Agent request               | Decision         | Initial backend dispatch |
| --------------------------- | ---------------- | ------------------------ |
| Navigate to loading zone    | allow            | Yes                      |
| Enter restricted zone       | block            | No                       |
| Navigate to maintenance bay | require_approval | No                       |
| Direct velocity request     | block            | No                       |
| Forged approval             | block            | No                       |
| Read status                 | log_only         | Yes (read only)          |

The local operator can approve or deny the exact pending maintenance mission. The
approval coordinator serializes actions, bounds and expires pending requests, consumes them
before dispatch, logs the trusted resolution, re-evaluates policy, rejects replays and
discards pending requests on restart. A changed policy or failed initial audit prevents dispatch.
The agent-facing request schema accepts no approval or operator credentials.

## Local operator console

```sh
python3 dashboard.py
```

Open the loopback URL printed in the terminal, then enter the fresh random operator session code.
The console invokes a scripted agent in the real Linux sandbox, displays pending approvals and
decision/audit records, and allows the operator to approve or deny. The map is illustrative; it displays
the last completed mission, not live location. The code is kept in browser memory and the server,
not an agent environment, audit file, cookie, or URL. This demo authenticates one local operator
session only; it is not the Enforra Cloud control center and has no hosted identity integration.

For any backend, select the agent action and watch the decision, dispatch state and audit.
The agent receives only bounded JSON input, not the operator code, backend object, workspace, or ROS
environment. The Linux sandbox isolates networking, process IDs, filesystem mounts, and capabilities;
it is a deliberately restricted example, not a general-purpose hostile-code sandbox or resource-quota system.

## Interactive 3D warehouse

In this directory, with the Linux prerequisites above, install the optional renderer once.
The dashboard serves it locally. Use a browser with WebGL 2.

```sh
npm install --prefix .enforra/visual --ignore-scripts --no-audit --no-fund three@0.170.0
python3 dashboard.py --audit ".enforra/warehouse-$(date +%s).jsonl"
```

Open the printed **3D simulation** URL, normally `http://127.0.0.1:8765/warehouse`, and enter
the terminal code. This starts with the in-memory controller. For a signed ROS 2 run, stop that
server and run `bash ros_security/run_lab.sh --warehouse` with the secure lab prerequisites below.
That mode checks the limited identity, then starts the dashboard with the signed gateway and
synthetic controller. Ctrl+C ends the session and deletes its temporary keys, audit and goal log.

1. **Deliver to loading**. The local SDK permits the job. The parcel robot moves after success.
2. **Compare restricted entry**. The illustrative browser-only robot crosses the red line.
   The protected view stays put. The gateway never sends a restricted goal.
3. **Request maintenance**. Try **Deny**, then request again and **Approve once**.
   Only the approved trip should add a completed job.
4. **Try direct velocity**. This submits an unsupported action to the gateway. The separate
   middleware probe in the signed lab exercises credential-level permissions.

The left comparison is an animation. There is no switch to disable enforcement. The right view
uses successful agent requests and the local audit (last 100 events), with illustrative routes,
timing and poses. No odometry, physical dynamics or continuous safety checking is implied.
Run one operator session with a fresh log for a consistent story. Look at the operator console
at `/` for additional actions. No third-party assets are fetched by the running page.

## Real ROS 2 transport lab (synthetic controller)

On a **simulation-only machine/VM with no physical robots connected**, install ROS 2 Jazzy,
`nav2_msgs`, the Python SDK, and a compatible RMW implementation. Source ROS first.

```sh
bash ros_security/run_transport_lab.sh
```

This starts a genuine ROS 2 action server (it records synthetic goals instead of moving a robot) and
runs the existing SDK through the adapter. The controller's own goal log must contain exactly the
routine delivery and one newly approved maintenance mission. A restricted request and replay must
not result in another goal. This lab is explicitly **transport-only**, not a DDS security proof.

To exercise DDS security separately, use a security-enabled Fast DDS build or supported secure
RMW, SROS2, and compatible cryptography tooling:

```sh
bash ros_security/run_lab.sh
```

The script generates ephemeral signed enclave permissions for the controller, gateway and a
limited ROS identity, with strict security enforcement. The limited identity must not create the
navigation action client, raw velocity publisher or unrelated service client. An unsecured participant
must not discover the secured action server. The test also checks
the actual controller goal log. It fails if setup, permissions, authorised calls or denial checks
fail; it never silently disables DDS security. A lab enclave is not actual credential containment
against users who can read all the trusted runner's files. A deployment must separate identities,
credentials, networks, and process privileges.

The Linux isolation test separately runs a real process and probes a host-local listening socket,
private file, host namespaces and inherited ROS environment. These tests apply only to the
explicitly sandboxed agent process; unrelated processes outside the isolation boundary are not contained.

## Optional Gazebo / Nav2 simulation

Use a dedicated machine/VM with **no physical robots connected**, ROS 2 Jazzy, Nav2 and Gazebo.
Follow the [Nav2 simulator quickstart](https://docs.nav2.org/jazzy/getting_started/quickstart/quickstart/)
to bring up the robot, initialize localization and wait until Nav2 is active.
In each terminal use an isolated ROS domain and loopback discovery scope:

```sh
export ROS_DOMAIN_ID=77
export ROS_LOCALHOST_ONLY=1
```

Inspect the simulated map and configure clear loading and maintenance waypoints. The following
coordinates are examples only; choose actual free poses in your simulator.

```sh
python3 dashboard.py --gazebo --loading 1.0 0.5 --maintenance 2.0 1.0
```

The adapter only maps authorized named destinations to trusted coordinates; no agent can
provide raw poses or velocity. It reports goal rejection, failures and timeouts. Cancellation
after a timeout is best effort, not evidence of a protective stop. The adapter does not retry
ambiguous outcomes.

## Evidence and limits

See [validation evidence](VALIDATION.md) for the actual development test results and environment.

- SDK policy evaluation, audit, approval dispatch conditions, and real ROS transport are separate
  evidence layers. The synthetic ROS action server is **not** evidence of physical movement,
  real Nav2 planning or Gazebo navigation.
- The Gazebo launch was attempted in the development environment but was blocked by an upstream
  bridge dependency mismatch and restricted network interface enumeration. Real Gazebo acceptance
  on a compatible host is still required.
- The ROS security policy covers the synthetic endpoint lab. Do not assume it covers all topics,
  services, bridge paths or nodes in an arbitrary Nav2/Gazebo deployment. Secure transport must
  be tested with the actual targeted RMW and certificate configuration.
- **Destination authorisation is not geofencing.** An authorised goal might produce a path through
  a restricted area. Independent hardware protections, real-time control, collision avoidance and
  emergency stops remain the robot system's responsibility.
- The operator console is local-only; cloud integration needs a separately authenticated operator
  decision flow bound to project, robot, action, policy version, expiry and a unique request.
- The SDK's local JSONL audit is not tamper-proof. A privileged host process, policy editor, leaked DDS
  credential or alternative unguarded robot interface is outside the example boundary.
- Never connect this POC to physical hardware. No package versions are published, and no new
  required dependencies are added to the Enforra workspace.
