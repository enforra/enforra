/* global document, fetch, setTimeout */
import { warehouse } from "./warehouse.js";
const $ = (id) => document.getElementById(id);
let code,
  draw,
  state,
  follow = false,
  busy = false,
  prior,
  epoch = 0;
const labels = {
  loading_zone: "Loading bay",
  restricted_zone: "Restricted zone",
  maintenance_bay: "Maintenance",
  unknown: "Unknown"
};
const results = {
  preview_allow: "Would allow",
  preview_block: "Would block",
  preview_require_approval: "Would ask",
  waiting: "Approval required",
  dispatched: "Allowed",
  arrived: "Arrived",
  blocked: "Blocked",
  denied: "Denied",
  revoked: "Approval revoked",
  expired: "Expired",
  failed: "Dispatch failed",
  fault: "Simulation fault",
  sync_failed: "Sync failed"
};
const reasons = {
  "destination-changed": "The destination conflicts with the selected work order.",
  "restricted-area": "The restricted zone is off limits for this agent.",
  "dispatch-paused": "An operator paused new jobs.",
  "maintenance-review": "Maintenance requires one-time operator permission.",
  "approved-service": "The operator authorized this exact trip.",
  "loading-order": "The destination matches the delivery order."
};
async function call(route, data) {
  const res = await fetch("/api/" + route, {
    method: data ? "POST" : "GET",
    headers: { Authorization: "Bearer " + code, "Content-Type": "application/json" },
    body: JSON.stringify(data)
  });
  if (!res.ok) throw new Error("Request unavailable. Check your session and refresh the state.");
  return res.json();
}
function paint(s) {
  state = s;
  const r = s.robot;
  const item = s.events.at(-1);
  const key = [r.sample, r.sim_time, r.phase, follow].join("/");
  if (prior !== key) {
    draw(null, null, 0, follow ? "close" : "wide", 0, r);
    prior = key;
  }
  $("link").textContent = "Nav2 + MuJoCo  ·  " + (s.cloud ? "Cloud checks" : "Local simulation");
  $("heading").textContent = s.fault
    ? "Simulation stopped"
    : s.running
      ? "Following the Nav2 route"
      : s.pending
        ? "Waiting for permission"
        : s.observe
          ? "Preview · no dispatch"
          : !s.open
            ? "New jobs paused"
            : "Warehouse dispatch";
  $("mode").textContent = s.observe ? "Enable dispatch" : "Preview only";
  $("pause").textContent = s.open ? "Pause new jobs" : "Resume new jobs";
  $("angle").textContent = follow ? "Wide view" : "Follow robot";
  $("phase").textContent = r.phase;
  $("time").textContent = r.sim_time.toFixed(2) + " s";
  $("xy").textContent =
    r.pose
      .slice(0, 2)
      .map((x) => x.toFixed(2))
      .join(", ") + " m";
  $("speed").textContent = r.speed.toFixed(2) + " m/s";
  $("count").textContent = s.count;
  $("review").hidden = !s.pending;
  if (s.pending) $("order").value = s.pending.order;
  $("yes").textContent = s.pending?.cloud ? "Check cloud approval" : "Approve once";
  $("send").textContent = s.observe ? "Preview mission" : "Submit mission";
  for (const id of ["mode", "pause", "send", "order", "instruction", "yes", "no"])
    $(id).disabled =
      busy ||
      s.running ||
      s.fault ||
      !!(s.pending && ["send", "order", "instruction"].includes(id));
  $("policy").textContent = "Policy " + s.policy + " · Revision " + s.revision;
  $("hash").textContent = item ? "Evidence " + item.hash.slice(0, 16) : "Local MiniLM agent";
  $("proposed").textContent = item
    ? item.order + "  /  " + labels[item.destination]
    : "LOCAL POLICY";
  $("decision").textContent = item ? results[item.status] || item.status : "No job sent";
  $("decision").className = item?.status || "";
  $("why").textContent = item
    ? (item.status === "arrived"
        ? "MuJoCo confirmed arrival within 6.5 cm of the destination."
        : reasons[item.rule] || item.rule) +
      (s.pending ? " Expires in " + s.pending.seconds + " s." : "")
    : "Preview a request before enabling dispatch.";
  $("history").replaceChildren(
    ...s.events
      .slice()
      .reverse()
      .map((e) => {
        const li = document.createElement("li");
        li.textContent = [
          e.order,
          labels[e.destination],
          e.status,
          e.rule,
          e.hash.slice(0, 10)
        ].join(" · ");
        return li;
      })
  );
}
async function sync() {
  const version = epoch;
  try {
    const s = await call("state");
    if (!busy && version === epoch) {
      paint(s);
      $("error").textContent = "";
    }
  } catch {
    $("error").textContent = "Telemetry unavailable. Last known position only.";
    for (const b of document.querySelectorAll("#panel button")) b.disabled = true;
  }
  setTimeout(sync, state?.running ? 90 : 450);
}
async function submit(body, route = "request") {
  if (busy) return;
  epoch += 1;
  busy = true;
  paint(state);
  try {
    await call(route, body);
    state = await call("state");
  } catch (e) {
    $("error").textContent = e.message;
  } finally {
    epoch += 1;
    busy = false;
    paint(state);
  }
}
$("error").textContent = "";
$("login").onsubmit = async (e) => {
  e.preventDefault();
  code = $("code").value;
  $("code").value = "";
  try {
    const s = await call("state");
    draw = warehouse($("scene"));
    paint(s);
    $("login").hidden = true;
    $("panel").hidden = false;
    sync();
  } catch (err) {
    $("error").textContent = err.message;
  }
};
$("form").onsubmit = (e) => {
  e.preventDefault();
  submit({ order: $("order").value, instruction: $("instruction").value });
};
$("mode").onclick = () =>
  submit({ setting: "observe", value: !state.observe, revision: state.revision });
$("pause").onclick = () =>
  submit({ setting: "open", value: !state.open, revision: state.revision });
$("angle").onclick = () => {
  follow = !follow;
  paint(state);
};
for (const id of ["yes", "no"])
  $(id).onclick = () =>
    submit({ request_id: state.pending.job, approved: id === "yes" }, "resolve");
