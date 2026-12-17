/* global document, fetch, requestAnimationFrame, performance */
import { warehouse, stops } from "./warehouse.js";

const $ = (id) => document.getElementById(id);
const controls = document.querySelectorAll("[data-go]");
const names = {
  loading_zone: "Loading bay",
  maintenance_bay: "Maintenance bay",
  restricted_zone: "Restricted zone",
  velocity: "Direct velocity command",
  charging_station: "Charging station"
};
let code = "",
  position = "charging_station",
  pending = null,
  close = false,
  locked = false,
  draw,
  other;
async function api(path, payload) {
  const response = await fetch("/api/" + path, {
    method: payload ? "POST" : "GET",
    headers: { Authorization: "Bearer " + code, "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Console unavailable");
  return result;
}
function lock(value) {
  locked = value;
  for (const button of controls) button.disabled = value || !!pending;
  for (const id of ["yes", "no", "angle"]) $(id).disabled = value;
}
function update(state) {
  $("backend").textContent = state.backend;
  const completed = state.events.filter(
    (e) => e.tool === "robot.navigate" && e.status === "executed"
  );
  $("count").textContent = completed.length;
  $("log").replaceChildren(
    ...state.events
      .slice()
      .reverse()
      .map((e) => {
        const li = document.createElement("li");
        li.textContent = [
          names[e.destination] || e.tool,
          e.decision.replaceAll("_", " "),
          e.status.replaceAll("_", " "),
          e.policy
        ]
          .filter(Boolean)
          .join(" · ");
        return li;
      })
  );
  pending = state.pending[0]?.request_id;
  $("actions").hidden = !pending;
  return completed.at(-1)?.destination || "charging_station";
}
function explain(destination, decision, why, color) {
  $("request").textContent = names[destination];
  $("decision").className = color;
  $("decision").textContent = decision;
  $("why").textContent = why;
}
function waitForApproval() {
  $("title").textContent = "The robot waits for permission";
  explain(
    "maintenance_bay",
    "Approval required",
    "An operator must authorize this trip. No job has been sent.",
    "require_approval"
  );
}
function view(compare = false) {
  $("baseline").hidden = !compare;
  $("angle").hidden = compare;
  $("caption").textContent = compare ? "With Enforra · stays put" : "Enforra · simulated motion";
  $("scene").width = compare ? 800 : 1280;
  $("scene").height = compare ? 712 : 800;
  draw(
    position,
    position,
    0,
    compare
      ? position === "maintenance_bay"
        ? "compareRight"
        : "compare"
      : close
        ? "close"
        : "wide"
  );
}
function move(render, from, to, seconds, mode) {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    function step(now) {
      try {
        const t = Math.min(1, (now - start) / (seconds * 1000));
        render(from, to, t, mode);
        if (t < 1) requestAnimationFrame(step);
        else resolve();
      } catch (error) {
        reject(error);
      }
    }
    requestAnimationFrame(step);
  });
}
async function submit(target, approval) {
  if (locked) return;
  lock(true);
  const resolving = approval !== undefined;
  try {
    close = false;
    $("angle").textContent = "Close-up";
    view();
    $("title").textContent = "Checking the request…";
    explain(target, "Checking…", "Waiting for the gateway.", "");
    const result = await (resolving
      ? api("resolve", { request_id: pending, approved: approval })
      : api(
          "request",
          target === "velocity"
            ? { action: "publish_velocity" }
            : { action: "navigate", destination: target }
        ));
    const latest = update(await api("state"));
    if (
      result.status === "executed" &&
      result.executed &&
      result.decision === "allow" &&
      latest === target &&
      Object.hasOwn(stops, target)
    ) {
      $("title").textContent = resolving ? "One trip approved" : "Delivery allowed";
      explain(
        target,
        resolving ? "Approved once" : "Allowed",
        resolving
          ? "The operator approved this request. Enforra checked it again and sent the job."
          : "The loading bay is permitted. The controller accepted this job.",
        "allow"
      );
      await move(
        draw,
        position,
        target,
        position === "charging_station" && target === "loading_zone" ? 4 : 6,
        "wide"
      );
      position = target;
    } else if (result.status === "blocked" && result.decision === "block") {
      if (target === "restricted_zone") {
        $("title").textContent = "Same request, different outcome";
        explain(
          target,
          "Blocked",
          "The red zone is off limits. Only the comparison robot enters it.",
          "block"
        );
        view(true);
        other ??= warehouse($("other"));
        await move(
          other,
          position,
          target,
          6,
          position === "maintenance_bay" ? "compareRight" : "compare"
        );
      } else {
        $("title").textContent = "No job sent";
        explain(target, "Blocked", "The gateway rejected this command before dispatch.", "block");
      }
    } else if (result.status === "pending_approval" && pending) waitForApproval();
    else if (result.status === "denied" || result.status === "not_pending") {
      $("title").textContent = "The robot stays put";
      explain(
        target,
        result.status === "denied" ? "Denied" : "Request expired",
        "This request cannot dispatch a job.",
        "block"
      );
    } else throw new Error("Check the operator log before continuing.");
    if (pending) waitForApproval();
  } catch (error) {
    $("title").textContent = "Check the operator console";
    explain(
      target,
      "Result unavailable",
      error.message + " Reload to reconcile the log before retrying.",
      "block"
    );
    return;
  }
  lock(false);
}
$("angle").onclick = () => {
  close = !close;
  $("angle").textContent = close ? "Wide view" : "Close-up";
  view();
};
for (const button of controls) button.onclick = () => submit(button.dataset.go);
$("yes").onclick = () => submit("maintenance_bay", true);
$("no").onclick = () => submit("maintenance_bay", false);
async function openLab() {
  const state = await api("state");
  draw = warehouse($("scene"));
  position = update(state);
  if (pending) waitForApproval();
  view();
  lock(false);
  $("auth").hidden = true;
  $("lab").hidden = false;
}
$("error").textContent = "";
$("auth").onsubmit = async (event) => {
  event.preventDefault();
  code = $("token").value;
  $("token").value = "";
  try {
    await openLab();
  } catch (error) {
    code = "";
    $("error").textContent = error.message;
  }
};
