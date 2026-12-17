/* global document, fetch */
"use strict";
const q = (selector) => document.querySelector(selector);
let code = "";
let busy = false;
async function api(path, payload) {
  const options = { headers: { Authorization: "Bearer " + code } };
  if (payload !== undefined) {
    options.method = "POST";
    options.headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(payload);
  }
  const response = await fetch(path, options);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || "Request failed");
  return body;
}
function make(tag, value, className) {
  const element = document.createElement(tag);
  element.textContent = value;
  if (className) element.className = className;
  return element;
}
const labels = {
  charging_station: "Charging station",
  loading_zone: "Loading zone",
  maintenance_bay: "Maintenance bay",
  restricted_zone: "Restricted area"
};
const colors = { allow: "success", block: "danger", require_approval: "warning" };
async function refresh() {
  const state = await api("/api/state");
  q("#backendLabel").textContent = state.backend;
  q("#pendingCount").textContent = state.pending.length;
  const pending = q("#pending");
  pending.replaceChildren();
  if (!state.pending.length) pending.append(make("p", "No requests awaiting approval.", "sub"));
  for (const item of state.pending) {
    const box = make("div", "", "pending-item");
    box.append(make("strong", labels[item.destination] || item.destination));
    box.append(make("p", "Awaiting your decision · expires in " + item.expires_in + "s", "sub"));
    const approve = make("button", "Approve once");
    const deny = make("button", "Deny", "secondary");
    approve.onclick = () =>
      dispatch("/api/resolve", { request_id: item.request_id, approved: true });
    deny.onclick = () => dispatch("/api/resolve", { request_id: item.request_id, approved: false });
    box.append(approve, deny);
    pending.append(box);
  }
  const events = q("#events");
  events.replaceChildren();
  let last = null;
  for (const event of state.events.slice().reverse()) {
    if (!last && event.tool === "robot.navigate" && event.status === "executed")
      last = event.destination;
    const row = make("tr", "");
    row.append(
      make("td", event.destination ? labels[event.destination] || event.destination : event.tool)
    );
    row.append(make("td", event.decision.replaceAll("_", " "), colors[event.decision] || ""));
    row.append(make("td", event.status.replaceAll("_", " ")));
    row.append(make("td", event.policy || "Default policy"));
    events.append(row);
  }
  q("#lastLocation").textContent = last ? labels[last] || last : "None";
  document
    .querySelectorAll("[data-location]")
    .forEach((zone) =>
      zone.classList.toggle("current", zone.dataset.location === (last || "charging_station"))
    );
}
async function dispatch(path, payload) {
  if (busy) return;
  busy = true;
  document.querySelectorAll("#console button").forEach((button) => (button.disabled = true));
  try {
    const result = await api(path, payload);
    q("#result").textContent =
      (result.decision ? result.decision.replaceAll("_", " ") + " · " : "") +
      result.status.replaceAll("_", " ") +
      (result.executed ? " · callback dispatched" : " · no callback dispatched");
    q("#result").className = "result " + (colors[result.decision] || "");
    await refresh();
  } catch (error) {
    q("#result").textContent = error.message;
    q("#result").className = "result danger";
  } finally {
    busy = false;
    document.querySelectorAll("#console button").forEach((button) => (button.disabled = false));
  }
}
q("#loginForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  code = q("#code").value;
  q("#code").value = "";
  try {
    await refresh();
    q("#login").hidden = true;
    q("#console").hidden = false;
  } catch (error) {
    code = "";
    q("#loginMessage").textContent = error.message;
  }
});
document.querySelectorAll("[data-action]").forEach((button) => {
  button.onclick = () => {
    const action = button.dataset.action;
    const payload =
      action === "status"
        ? { action: "status" }
        : action === "velocity"
          ? { action: "publish_velocity" }
          : action === "forged"
            ? { action: "navigate", destination: "maintenance_bay", approved: true }
            : { action: "navigate", destination: action };
    dispatch("/api/request", payload);
  };
});
q("#refresh").onclick = () =>
  refresh().catch((error) => {
    q("#result").textContent = error.message;
  });
