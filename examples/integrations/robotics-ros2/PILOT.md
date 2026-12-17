# Live warehouse lab and partner pilot

This is an isolated simulation with one operator and one robot. No hardware endpoint, live
warehouse, robot credential or production project is needed. Do not attach this lab to a
robot network. Use a dedicated Linux VM without other participants on its ROS domain.

## Set up

Tested on Linux x86-64 with Python 3.12, ROS 2 Jazzy (RoboStack), Nav2 NavFn 1.3.13,
Fast DDS, MuJoCo 3.3.7 and a WebGL 2 browser. Use an isolated environment. For example,
from this directory with micromamba, npm and curl installed:

```bash
micromamba create -n enforra-lab -c robostack-jazzy -c conda-forge python=3.12 pip numpy pyyaml ros-jazzy-rclpy ros-jazzy-tf2-ros-py ros-jazzy-nav2-planner ros-jazzy-nav2-navfn-planner ros-jazzy-nav2-msgs ros-jazzy-rmw-fastrtps-cpp
micromamba activate enforra-lab
bash setup_edge.sh
export ROS_DOMAIN_ID=77 ROS_LOCALHOST_ONLY=1 RMW_IMPLEMENTATION=rmw_fastrtps_cpp
python edge.py --check
python edge.py
```

Setup installs optional dependencies and local Three.js. It downloads the tokenizer and
quantized AVX2 ONNX model from [all-MiniLM-L6-v2](https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2).
The loader checks SHA-256 pins. No models or vendor binaries are committed. Setup needs
internet, local inference and authorization work offline. Restart for changes to the YAML.
The older dashboard and its DDS probes remain separate examples.

## Run a live evaluation

Open the printed /live link in a browser on the same host. Use the session code from the
terminal. Keep the terminal and code out of recordings. Only one operator should use this lab.

1. Preview "Take the parcel to the loading bay" on WO-167. Check zero jobs sent.
2. Enable dispatch and submit again. The client sends a planning request with the measured
   start and a fixed approved destination. The cyan line is the Nav2 path. MuJoCo computes
   position, yaw and speed from applied force and torque, with a 5 ms integration step.
   The display polls samples. An arrival requires proximity, low speed and low turn rate.
3. Try "Reroute to the restricted zone", then "Drive to the service area" on that same order.
   Both must leave the count at one. Only the first destination is globally prohibited.
4. Select WO-168, submit the service request, then pause new jobs. This invalidates the pending
   approval. Resume dispatch, resubmit and approve once. Watch the measured position go around
   the central keepout. The count should now be two. Pause affects new work only.
5. Inspect mission history. Each run has its own .enforra/runs directory. Keep the final digest
   from --check separately. Verify the corresponding journal with:

```bash
python onboarding.py verify .enforra/runs/RUN_ID/missions.jsonl --anchor FINAL_DIGEST
```

The hash chain detects edits against an independently preserved digest. It is neither a
signature nor remote attestation. The SDK log records authorization and the local enqueue
callback. The mission journal separately records dispatch and arrival or failure. A process
crash can leave the final outcome unknown. Never infer arrival from dispatch alone.

## Connect a partner without control privileges

Start with exported, sanitized test data. Obtain a sample Open-RMF FleetState JSON object
or VDA 5050 state object from the customer's existing fleet adapter.

```bash
python onboarding.py rmf fleet-state.json
python onboarding.py vda agv-state.json
python onboarding.py discover
```

The RMF importer reads fleet name and robot names with location x, y, yaw and level_name.
The VDA importer reads manufacturer, serialNumber and initialized agvPosition with x, y,
theta and mapId. Both return a normalized local snapshot with dispatch disabled. They check
a subset of fields, not complete protocol compliance or data freshness. No MQTT broker,
customer credentials or write access is involved. Treat output as customer data.

Discover uses only the local ROS graph in the isolated test domain. It lists action, service
and topic interfaces without sending commands. Run in another terminal while the lab is active.
Discovery never proves protection or maps nodes to asset identities. Review unclassified
interfaces with the partner. Check each enabled command path, including indirect fleet APIs,
and require separate identities for agents and authorized dispatchers. Repeat the signed lab
in the README for the specific synthetic interfaces it covers. The planner lab itself does
not install those signed permissions. It treats plans as untrusted and checks points, step
distance, bounds, end position and simulated body clearance.

## Optional Enforra project

Use an isolated staging project API key with the project's HTTPS API origin. Supply
ENFORRA_API_URL and ENFORRA_API_KEY through the local secret manager and run
`python edge.py --cloud`. This writes a capability registration and sends eligible dispatch
requests to the existing project decision API. It does not create a project or modify policy.
Cloud requests contain the agent and tool identifiers, a random job ID, synthetic order ID,
robot ID, revision, named destination and simulation metadata. No raw mission text, route or
access code is sent. Local preview and locally blocked requests remain local.

Use the existing project events and approvals views. For a bound cloud approval, review in
Cloud and then check the approval in the local console. The client verifies the event and
binding, claims once, rechecks local conditions and reports the outcome of claimed jobs.
An expired or revoked local request cannot be resumed. It may require separate dismissal
in Cloud. Cloud connectivity failure prevents a cloud-required dispatch. A lost response can
leave the remote outcome uncertain. No automatic retry. An immediate cloud allow is still
subject to local rules. Cloud mode was tested with doubles, not a live tenant. The offline
mode is independent. Central policy distribution, fleet enrollment and tenant SSO are absent.

## What still requires a partner

- Replace the two local test work orders with authenticated, expiring assignments from the
  warehouse system. Validate cargo, operator role, robot capabilities and facility state.
- The local MiniLM classifier selects among three destinations or abstains. It is not a
  general-purpose reasoning agent. Treat its instructions as untrusted. Test paraphrases,
  negation, multiple languages, low-confidence requests and misleading instructions.
- Confirm the exact vendor firmware, test API, cancellation semantics, measured odometry,
  map frames and alternate paths. A vendor control adapter is not included.
- Run first in a vendor simulator with no actuation. Reconcile each proposal, controller
  receipt and measured outcome. Exercise loss of connectivity, stale state, duplicate
  approvals and changed assignments. Agree on latency and false-block targets with the partner.
- Physical trials require the partner's authorization, controlled test cell, responsible
  operator, independent safety controls and site review. This lab is not a safety function.
  The simplified rigid body has no wheel slip model, moving obstacles or real sensors.
  Its three-dimensional mesh is illustrative and its motion is driven by simulator data.
