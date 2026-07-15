let state = { tasks: [], tools: [], users: [], usage: { totals: {}, byUser: [], projection: {} }, setup: {}, permissions: {}, desktop: { isDesktopApp: false } };
let demoTaskId = null;
let numberUserId = null;
let pendingNumber = null;
let onboardingStep = 0;
let onboardingPrompted = false;
let onboardingUserCreated = false;
let quickUserRequestId = crypto.randomUUID();
let onboardingRequestId = crypto.randomUUID();
let setupProvisionedNumber = "";
const $ = (selector) => document.querySelector(selector);

function escapeHtml(value = "") {
  return String(value).replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[char]);
}

function showView(id) {
  document.querySelectorAll(".view,.nav").forEach((el) => el.classList.remove("active"));
  $(`#${id}`)?.classList.add("active");
  $(`.nav[data-view='${id}']`)?.classList.add("active");
  $("h1").textContent = ({ home: "Command center", calls: "Call history", users: "Users & numbers", costs: "Usage & costs", tools: "Tools & plugins", setup: "Setup" })[id] || "CallPilot";
}

function money(value, digits = 2) { return `$${Number(value || 0).toFixed(digits)}`; }
function notify(message, error = false) { const toast = $("#toast"); toast.textContent = message; toast.style.borderColor = error ? "#71303c" : "#31404e"; toast.classList.add("show"); setTimeout(() => toast.classList.remove("show"), 2500); }
async function api(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { "content-type": "application/json", ...(options.headers || {}) } });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error || `Request failed (${response.status})`);
  return value;
}

function when(date) {
  const seconds = Math.round((Date.now() - new Date(date).getTime()) / 1000);
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return new Date(date).toLocaleDateString();
}

function render() {
  const tasks = state.tasks || [];
  const users = state.users || [];
  const usage = state.usage || { totals: {}, byUser: [], projection: {} };
  const selectedUser = users.find((user) => user.id === $("#userSelect")?.value) || users[0];
  $("#phone").textContent = selectedUser?.phoneNumber || `${users.length} profile${users.length === 1 ? "" : "s"} — number pending`;
  $("#agentMode").textContent = state.mode === "ai" ? "AI" : "Demo";
  $("#modelState").textContent = state.mode === "ai" ? "Reasoning online" : "No API key";
  $("#completedCount").textContent = tasks.filter((task) => task.status === "completed").length;
  $("#userCount").textContent = users.filter((user) => user.enabled).length;
  $("#spendTotal").textContent = money(usage.totals?.estimatedUsd, 4);
  $("#endpoint").textContent = state.publicUrl ? `${state.publicUrl}/twilio/voice` : "Not configured";
  $("#pipeline").textContent = `${state.phoneMode || "browser"} · ${state.speechProvider || "demo"}`;
  $("#callerCount").textContent = users.length ? `${users.length} personal number profile${users.length === 1 ? "" : "s"}` : "No user profiles yet";
  $("#googleConnect").textContent = state.googleConfigured ? "Reconnect Google" : "Connect Google";
  $("#googleConnect").href = selectedUser ? `/auth/google/start?user=${encodeURIComponent(selectedUser.id)}` : "#";
  const select = $("#userSelect");
  if (select) { const selected = select.value; select.innerHTML = users.map((user) => `<option value="${escapeHtml(user.id)}" ${user.id === selected ? "selected" : ""}>${escapeHtml(user.name)}</option>`).join(""); }

  $("#activityList").innerHTML = tasks.length ? tasks.slice(0, 4).map((task) => `
    <div class="activity-row"><span class="task-icon">${task.tool?.includes("file") ? "⌕" : task.tool?.includes("web") ? "↗" : "⌁"}</span>
    <div><b>${escapeHtml(task.title)}</b><small>${escapeHtml(task.caller)} · ${when(task.updatedAt)}</small></div><span class="badge ${task.status}">${escapeHtml(task.status.replaceAll("_", " "))}</span></div>`).join("") : `<div class="empty"><span>◌</span><p>No calls yet</p><small>Place a call or try the simulator.</small></div>`;

  $("#taskTable").innerHTML = `<div class="table-row head"><div>REQUEST</div><div>CALLER / USER</div><div>TIME / OPENAI</div><div>STATUS</div></div>` + (tasks.length ? tasks.map((task) => `
    <div class="table-row"><div><b>${escapeHtml(task.title)}</b></div><span>${escapeHtml(task.caller)}${task.userId ? ` · ${escapeHtml(task.userId)}` : ""}</span><span>${when(task.createdAt)}${task.usage ? ` · $${Number(task.usage.estimatedUsd).toFixed(4)}` : ""}</span><div><span class="badge ${task.status}">${escapeHtml(task.status.replaceAll("_", " "))}</span></div></div>`).join("") : `<div class="empty"><p>No tasks recorded</p></div>`);

  $("#toolGrid").innerHTML = (state.tools || []).map((tool) => `<article class="card tool-card"><div class="tool-head"><h3>${escapeHtml(tool.name.replaceAll("_", " "))}</h3><span class="risk ${tool.risk}">${escapeHtml(tool.risk)}</span></div><p>${escapeHtml(tool.description)}</p></article>`).join("");

  $("#profileTotal").textContent = users.length;
  $("#addUser").hidden = Boolean(state.managed && users.length);
  $("#numberTotal").textContent = users.filter((user) => user.phoneNumber).length;
  $("#enabledTotal").textContent = users.filter((user) => user.enabled).length;
  $("#monthlyFloor").textContent = money(users.filter((user) => user.enabled).length * (usage.projection?.localSpeechPerUser || 2.05));
  $("#userGrid").innerHTML = users.length ? users.map((user) => {
    const row = usage.byUser?.find((item) => item.userId === user.id) || {};
    return `<article class="card user-card ${user.enabled ? "" : "disabled"}">
      <div class="user-head"><span class="avatar">${escapeHtml(user.name.slice(0, 2).toUpperCase())}</span><div><h3>${escapeHtml(user.name)}</h3><p>${escapeHtml(user.id)} · ${escapeHtml(user.model)}</p></div><span class="badge ${user.enabled ? "" : "denied"}">${user.enabled ? "active" : "disabled"}</span></div>
      <div class="number-box"><div><small>PERSONAL NUMBER</small><b>${escapeHtml(user.phoneNumber || "Not assigned")}</b></div><button data-number="${escapeHtml(user.id)}" ${state.managed ? "disabled" : ""}>${state.managed ? "Managed" : user.phoneNumber ? "Change" : "Get number"}</button></div>
      <div class="user-details"><div class="detail"><small>WORKSPACE</small><span title="${escapeHtml(user.workspaceRoot)}">${escapeHtml(user.workspaceRoot)}</span></div><div class="detail"><small>APPROVED CALLERS</small><span>${user.allowedCallers.length} number${user.allowedCallers.length === 1 ? "" : "s"}</span></div><div class="detail"><small>NOTIFICATION</small><span>${escapeHtml(user.notifyChannel)}${user.notifyTo ? ` · ${escapeHtml(user.notifyTo)}` : ""}</span></div><div class="detail"><small>MODEL TOKENS</small><span>${money(row.estimatedUsd, 4)} · ${row.tasks || 0} tasks</span></div></div>
      <div class="user-actions"><button class="secondary" data-edit="${escapeHtml(user.id)}">Edit profile</button><button class="${user.enabled ? "danger" : "secondary"}" data-toggle="${escapeHtml(user.id)}">${user.enabled ? "Disable access" : "Enable access"}</button></div>
    </article>`;
  }).join("") : `<article class="card empty"><span>♙</span><p>No user profiles</p><small>Add the first user to create a personal voice agent.</small></article>`;

  $("#costActual").textContent = money(usage.totals?.estimatedUsd, 4);
  $("#inputTokens").textContent = Number(usage.totals?.inputTokens || 0).toLocaleString();
  $("#outputTokens").textContent = Number(usage.totals?.outputTokens || 0).toLocaleString();
  const activeUsers = users.filter((user) => user.enabled).length;
  $("#localProjection").textContent = `${money(activeUsers * (usage.projection?.localSpeechPerUser || 2.05))}/mo`;
  $("#cloudProjection").textContent = `${money(activeUsers * (usage.projection?.cloudSpeechLowPerUser || 2.5))}–${money(activeUsers * (usage.projection?.cloudSpeechHighPerUser || 3))}/mo`;
  const maxSpend = Math.max(...(usage.byUser || []).map((row) => row.estimatedUsd), 0.0001);
  $("#usageRows").innerHTML = usage.byUser?.length ? usage.byUser.map((row) => `<div class="usage-row"><div><b>${escapeHtml(users.find((user) => user.id === row.userId)?.name || row.userId)}</b><small>${row.tasks} tasks · ${Number(row.inputTokens + row.outputTokens).toLocaleString()} tokens</small></div><div class="usage-bar"><i style="width:${Math.max(2, row.estimatedUsd / maxSpend * 100)}%"></i></div><span>${money(row.estimatedUsd, 4)}</span></div>`).join("") : `<div class="empty compact"><p>No measured usage yet</p></div>`;

  const health = [
    [state.managed ? "Personal number" : "Twilio", state.setup?.twilio, "Calling"], [state.managed ? "Shared AI" : "OpenAI", state.setup?.openai, "Agent"],
    [state.managed ? "Device relay" : "Public tunnel", state.managed ? state.relayConnected : state.setup?.tunnel, state.managed ? "Outbound encrypted connection" : "Webhooks"], ["Google", state.setup?.google, "Email & calendar"],
    ["Accessibility", state.permissions?.accessibility, "Mac control"], ["Production", state.setup?.production, "Security mode"]
  ];
  $("#healthGrid").innerHTML = health.map(([name, ok, detail]) => `<div class="health-item ${ok ? "ok" : ""}"><i></i><b>${name}</b><small>${ok ? "Ready" : "Not configured"} · ${detail}</small></div>`).join("");

  const permissions = [
    ["Accessibility", state.permissions?.accessibility, "Typing & clicking"],
    ["Downloads", state.permissions?.downloads, "Read & write"],
    ["Desktop", state.permissions?.desktop, "Read & write"],
    ["Automation", state.permissions?.automation, "App scripting gate"],
    ["Screen recording", state.permissions?.screenRecording, "Visual fallback" ]
  ];
  $("#permissionGrid").innerHTML = permissions.map(([name, ok, detail]) => `<div class="permission-item ${ok ? "ok" : ""}"><i></i><div><b>${escapeHtml(name)}</b><small>${ok ? "Ready" : ok === null ? "Approve in Settings" : "Permission needed"} · ${escapeHtml(detail)}</small></div></div>`).join("");
  $("#nodeExecutable").textContent = state.permissions?.nodeExecutable ? `Grant access to: ${state.permissions.nodeExecutable}` : "Checking the local service executable…";
  $("#desktopSetupCard").hidden = !state.desktop?.isDesktopApp;
  if (state.desktop?.isDesktopApp && !state.desktop?.onboardingComplete && !onboardingPrompted) {
    onboardingPrompted = true; setTimeout(() => openOnboarding(), 250);
  }
}

async function refresh() {
  try {
    const [nextState, permissions] = await Promise.all([
      api("/api/state"),
      api("/api/permissions").catch(() => ({}))
    ]);
    state = { ...nextState, permissions };
    render();
  }
  catch { $("#connectionText").textContent = "Agent disconnected"; $(".status .dot").style.background = "#ff7185"; }
}

document.querySelectorAll(".nav").forEach((button) => button.addEventListener("click", () => showView(button.dataset.view)));
document.querySelectorAll("[data-view-target]").forEach((button) => button.addEventListener("click", () => showView(button.dataset.viewTarget)));
document.querySelectorAll("[data-close]").forEach((button) => button.addEventListener("click", () => $(`#${button.dataset.close}`).close()));
document.querySelectorAll("[data-permission]").forEach((button) => button.addEventListener("click", async () => {
  try {
    await api("/api/permissions/open", { method: "POST", body: JSON.stringify({ pane: button.dataset.permission }) });
    notify("System Settings opened. Approve CallPilot, then return here.");
    setTimeout(refresh, 1500);
  } catch (error) { notify(error.message, true); }
}));

function callerAreaCode(value) {
  const digits = value.replace(/\D/g, "");
  return digits.length >= 4 && digits.startsWith("1") ? digits.slice(1, 4) : "";
}

function openQuickUserForm() {
  $("#quickUserForm").reset();
  quickUserRequestId = crypto.randomUUID();
  $("#quickUserId").dataset.edited = ""; $("#quickAreaCode").dataset.edited = "";
  $("#quickUserFields").hidden = false; $("#quickUserSuccess").hidden = true; $("#quickUserProgress").hidden = true;
  $("#quickUserError").textContent = ""; $("#quickUserSubmit").disabled = false; $("#quickUserSubmit").textContent = "Create user & connect number";
  $("#quickUserModel").value = "gpt-5.4-nano";
  $("#quickChooseWorkspace").hidden = !state.desktop?.isDesktopApp;
  $("#quickUserDialog").showModal();
}

$("#quickUserName").addEventListener("input", () => { if (!$("#quickUserId").dataset.edited) $("#quickUserId").value = ownerSlug($("#quickUserName").value); });
$("#quickUserId").addEventListener("input", () => { $("#quickUserId").dataset.edited = "true"; });
$("#quickUserCaller").addEventListener("input", () => { if (!$("#quickAreaCode").dataset.edited) $("#quickAreaCode").value = callerAreaCode($("#quickUserCaller").value); });
$("#quickAreaCode").addEventListener("input", () => { $("#quickAreaCode").dataset.edited = "true"; });
$("#quickChooseWorkspace").addEventListener("click", async () => {
  try { const result = await api("/api/desktop/choose-directory", { method: "POST", body: "{}" }); if (result.path) $("#quickWorkspace").value = result.path; }
  catch (error) { $("#quickUserError").textContent = error.message; }
});
$("#quickUserForm").addEventListener("submit", async (event) => {
  event.preventDefault(); if (!event.currentTarget.reportValidity()) return;
  const caller = $("#quickUserCaller").value.trim();
  const notifyChannel = $("#quickUserNotify").value;
  const notifyTo = $("#quickUserNotifyTo").value.trim() || (notifyChannel === "sms" ? caller : "");
  const button = $("#quickUserSubmit"); button.disabled = true; button.textContent = "Connecting…";
  $("#quickUserError").textContent = ""; $("#quickUserProgress").hidden = false;
  const messages = ["Checking unused numbers first…", "Configuring the secure voice webhook…", "Creating the isolated local profile…"];
  const timers = messages.map((message, index) => setTimeout(() => { $("#quickUserProgress span").textContent = message; }, 900 * (index + 1)));
  try {
    const result = await api("/api/users/quick-onboard", { method: "POST", body: JSON.stringify({
      requestId: quickUserRequestId, id: $("#quickUserId").value.trim(), name: $("#quickUserName").value.trim(),
      workspaceRoot: $("#quickWorkspace").value.trim(), allowedCallers: [caller], pin: $("#quickUserPin").value,
      notifyChannel, notifyTo, model: $("#quickUserModel").value, areaCode: $("#quickAreaCode").value,
      confirmPurchase: $("#quickPurchaseConsent").checked
    }) });
    timers.forEach(clearTimeout); $("#quickUserProgress").hidden = true; $("#quickUserFields").hidden = true; $("#quickUserSuccess").hidden = false;
    $("#quickSuccessTitle").textContent = `${result.user.name}'s agent is connected`;
    $("#quickSuccessMessage").textContent = result.purchased ? "A dedicated Twilio number was purchased and its incoming-call webhook is ready." : result.existing ? "This onboarding request had already completed safely; no second number was purchased." : "An unused number already in your Twilio account was assigned, avoiding another purchase.";
    $("#quickSuccessNumber").textContent = result.phoneNumber;
    await refresh();
  } catch (error) {
    timers.forEach(clearTimeout); $("#quickUserProgress").hidden = true; $("#quickUserError").textContent = error.message;
    button.disabled = false; button.textContent = "Create user & connect number";
  }
});
$("#quickCopyNumber").addEventListener("click", async () => { await navigator.clipboard.writeText($("#quickSuccessNumber").textContent); notify("Personal number copied"); });
$("#quickUserDone").addEventListener("click", () => { $("#quickUserDialog").close(); showView("users"); });

function openUserForm(user) {
  $("#userForm").reset();
  $("#editUserId").value = user?.id || "";
  $("#userFormTitle").textContent = user ? "Edit user" : "Add user";
  $("#userName").value = user?.name || "";
  $("#userId").value = user?.id || "";
  $("#userId").readOnly = Boolean(user);
  $("#userCallers").value = user?.allowedCallers?.join(", ") || "";
  $("#userWorkspace").value = user?.workspaceRoot || "";
  $("#userPin").required = !user;
  $("#pinHelp").textContent = user ? "Leave blank to keep the existing PIN." : "Required for new users.";
  $("#userModel").value = user?.model || "gpt-5.4-nano";
  $("#userNotify").value = user?.notifyChannel || "none";
  $("#userNotifyTo").value = user?.notifyTo || "";
  $("#userEnabled").checked = user?.enabled ?? true;
  $("#userDialog").showModal();
}

function userPayload(user) {
  const payload = {
    id: user.id, name: user.name, phoneNumber: user.phoneNumber || "", workspaceRoot: user.workspaceRoot,
    allowedCallers: user.allowedCallers, notifyChannel: user.notifyChannel, notifyTo: user.notifyTo || "",
    model: user.model, enabled: user.enabled
  };
  return payload;
}

async function loadOwnedNumbers() {
  $("#ownedNumbers").innerHTML = `<div class="empty compact"><p>Checking owned numbers…</p></div>`;
  try {
    const result = await api("/api/twilio/owned");
    const user = state.users.find((item) => item.id === numberUserId);
    $("#ownedNumbers").innerHTML = result.numbers.length ? result.numbers.map((number) => {
      const assigned = user?.phoneNumber === number.phoneNumber;
      return `<div class="number-result"><b>${escapeHtml(number.phoneNumber)}</b><span>${number.voice ? "Voice" : "No voice"} · ${number.sms ? "SMS" : "No SMS"}</span><button class="${assigned ? "secondary" : "primary"}" data-assign="${escapeHtml(number.phoneNumber)}" ${assigned ? "disabled" : ""}>${assigned ? "Assigned" : "Assign"}</button></div>`;
    }).join("") : `<div class="empty compact"><p>No owned Twilio numbers found.</p></div>`;
  } catch (error) { $("#ownedNumbers").innerHTML = `<div class="empty compact"><p>${escapeHtml(error.message)}</p></div>`; }
}

$("#addUser").addEventListener("click", openQuickUserForm);
$("#userForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const editId = $("#editUserId").value;
  try {
    const existing = state.users.find((user) => user.id === editId);
    const payload = {
      id: $("#userId").value.trim(), name: $("#userName").value.trim(), phoneNumber: existing?.phoneNumber || "",
      workspaceRoot: $("#userWorkspace").value.trim(),
      allowedCallers: $("#userCallers").value.split(",").map((value) => value.trim()).filter(Boolean),
      notifyChannel: $("#userNotify").value, notifyTo: $("#userNotifyTo").value.trim(),
      model: $("#userModel").value, enabled: $("#userEnabled").checked
    };
    if ($("#userPin").value) payload.pin = $("#userPin").value;
    await api(editId ? `/api/users/${encodeURIComponent(editId)}` : "/api/users", { method: editId ? "PUT" : "POST", body: JSON.stringify(payload) });
    $("#userDialog").close();
    notify(editId ? "User updated" : "User created");
    await refresh();
  } catch (error) { notify(error.message, true); }
});

$("#userGrid").addEventListener("click", async (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  const edit = button.dataset.edit;
  const toggle = button.dataset.toggle;
  const number = button.dataset.number;
  if (edit) return openUserForm(state.users.find((user) => user.id === edit));
  if (number) {
    numberUserId = number;
    const user = state.users.find((item) => item.id === number);
    $("#numberUser").textContent = `For ${user?.name || number}`;
    $("#numberResults").innerHTML = `<div class="empty compact"><p>Search an area code to see available voice numbers.</p></div>`;
    $("#numberDialog").showModal();
    return void loadOwnedNumbers();
  }
  if (toggle) {
    const user = state.users.find((item) => item.id === toggle);
    if (!user) return;
    try {
      if (user.enabled) await api(`/api/users/${encodeURIComponent(user.id)}`, { method: "DELETE" });
      else await api(`/api/users/${encodeURIComponent(user.id)}`, { method: "PUT", body: JSON.stringify(userPayload({ ...user, enabled: true })) });
      notify(user.enabled ? "User access disabled" : "User access enabled");
      await refresh();
    } catch (error) { notify(error.message, true); }
  }
});

$("#numberSearch").addEventListener("submit", async (event) => {
  event.preventDefault();
  const areaCode = $("#areaCode").value.trim();
  $("#numberResults").innerHTML = `<div class="empty compact"><p>Searching Twilio inventory…</p></div>`;
  try {
    const result = await api(`/api/twilio/numbers${areaCode ? `?areaCode=${encodeURIComponent(areaCode)}` : ""}`);
    $("#numberResults").innerHTML = result.numbers.length ? result.numbers.map((number) => `<div class="number-result"><b>${escapeHtml(number.phoneNumber)}</b><span>${escapeHtml([number.locality, number.region].filter(Boolean).join(", ") || "United States")}</span><button class="primary" data-buy="${escapeHtml(number.phoneNumber)}">Choose</button></div>`).join("") : `<div class="empty compact"><p>No matching numbers found.</p></div>`;
  } catch (error) { $("#numberResults").innerHTML = `<div class="empty compact"><p>${escapeHtml(error.message)}</p></div>`; }
});

$("#numberResults").addEventListener("click", (event) => {
  const number = event.target.closest("button")?.dataset.buy;
  if (!number) return;
  pendingNumber = number;
  const user = state.users.find((item) => item.id === numberUserId);
  $("#purchaseNumber").textContent = number;
  $("#purchaseUser").textContent = user?.name || numberUserId;
  $("#purchaseConfirm").value = "";
  $("#purchaseButton").disabled = true;
  $("#purchaseDialog").showModal();
});

$("#ownedNumbers").addEventListener("click", async (event) => {
  const phoneNumber = event.target.closest("button")?.dataset.assign;
  if (!phoneNumber || !numberUserId) return;
  try {
    const result = await api("/api/twilio/assign", { method: "POST", body: JSON.stringify({ userId: numberUserId, phoneNumber }) });
    $("#numberDialog").close();
    notify(result.webhookConfigured ? `${phoneNumber} assigned and connected` : `${phoneNumber} assigned; tunnel still required`);
    await refresh();
  } catch (error) { notify(error.message, true); }
});

$("#purchaseConfirm").addEventListener("input", (event) => { $("#purchaseButton").disabled = event.target.value !== "PURCHASE"; });
$("#purchaseButton").addEventListener("click", async () => {
  if ($("#purchaseConfirm").value !== "PURCHASE" || !pendingNumber || !numberUserId) return;
  $("#purchaseButton").disabled = true;
  try {
    await api("/api/twilio/purchase", { method: "POST", body: JSON.stringify({ userId: numberUserId, phoneNumber: pendingNumber, confirm: "PURCHASE" }) });
    $("#purchaseDialog").close(); $("#numberDialog").close();
    notify(`${pendingNumber} purchased and assigned`);
    await refresh();
  } catch (error) { notify(error.message, true); $("#purchaseButton").disabled = false; }
});
$("#copyPhone").addEventListener("click", async () => { const phone = (state.users || []).find((user) => user.id === $("#userSelect")?.value)?.phoneNumber || state.users?.[0]?.phoneNumber; if (phone) await navigator.clipboard.writeText(phone); notify(phone ? "Phone number copied" : "No number assigned", !phone); });
$("#simulateForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = $("#simInput"); const text = input.value.trim(); if (!text) return;
  $("#chat").insertAdjacentHTML("beforeend", `<div class="bubble user">${escapeHtml(text)}</div>`); input.value = "";
  try {
    const response = await fetch("/api/simulate", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, taskId: demoTaskId, userId: $("#userSelect")?.value }) }).then((res) => res.json());
    if (response.error) throw new Error(response.error);
    demoTaskId = response.task.id;
    $("#chat").insertAdjacentHTML("beforeend", `<div class="bubble agent">${escapeHtml(response.speech)}</div>`);
    $("#chat").scrollTop = $("#chat").scrollHeight;
    await refresh();
  } catch (error) { $("#chat").insertAdjacentHTML("beforeend", `<div class="bubble agent">${escapeHtml(error.message)}</div>`); }
});

const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
if (SpeechRecognition) {
  const recognition = new SpeechRecognition();
  recognition.lang = "en-US";
  recognition.interimResults = true;
  recognition.continuous = false;
  recognition.onstart = () => $("#micButton").classList.add("listening");
  recognition.onend = () => $("#micButton").classList.remove("listening");
  recognition.onresult = (event) => {
    const result = [...event.results].map((item) => item[0].transcript).join(" ");
    $("#simInput").value = result;
    if (event.results[event.results.length - 1].isFinal) $("#simulateForm").requestSubmit();
  };
  $("#micButton").addEventListener("click", () => recognition.start());
} else {
  $("#micButton").hidden = true;
}

function connectEvents() {
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/events`);
  ws.onmessage = ({ data }) => { const event = JSON.parse(data); if (event.type === "task") { state.tasks = [event.task, ...state.tasks.filter((task) => task.id !== event.task.id)]; render(); } };
  ws.onclose = () => setTimeout(connectEvents, 1500);
}
refresh(); connectEvents();
$("#userSelect").addEventListener("change", () => { demoTaskId = null; render(); });

function ownerSlug(value) { return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40); }

function setOnboardingStep(step) {
  onboardingStep = Math.min(Math.max(step, 0), 4);
  document.querySelectorAll(".onboarding-panel").forEach((panel) => panel.classList.toggle("active", Number(panel.dataset.panel) === onboardingStep));
  document.querySelectorAll("[data-onboarding-step]").forEach((button) => button.classList.toggle("active", Number(button.dataset.onboardingStep) === onboardingStep));
  $("#onboardingBack").disabled = onboardingStep === 0;
  const provisionsNumber = onboardingStep === 4 && !state.users?.length && $("#setupPhoneMode").value !== "browser";
  $("#onboardingNext").textContent = onboardingStep === 4 ? (provisionsNumber ? "Create agent & get number" : "Save & restart") : "Continue";
  $("#onboardingError").textContent = "";
  if (onboardingStep === 4) renderSetupReview();
}

function renderSetupReview() {
  const mode = $("#setupPhoneMode").value;
  const workspace = $("#setupWorkspace").value.trim() || state.users?.[0]?.workspaceRoot || "Not selected";
  const existingNumber = state.users?.[0]?.phoneNumber;
  const rows = [
    ["Agent model", $("#setupOpenAIModel").value],
    ["Phone access", mode === "managed" ? "Managed personal number" : mode === "browser" ? "Browser voice only" : mode === "twilio-media" ? "Twilio Media Streams" : "Twilio ConversationRelay"],
    [mode === "managed" ? "Shared gateway" : "Public tunnel", mode === "managed" ? $("#setupControlPlaneUrl").value.trim() : ($("#setupPublicUrl").value.trim() || (state.desktop?.tunnelConfigured ? "Saved" : "Not configured"))],
    ["Owner", $("#setupOwnerName").value.trim() || state.users?.[0]?.name || "Existing profile"],
    ["Dedicated number", mode === "browser" ? "Not used" : setupProvisionedNumber || existingNumber || (state.users?.length ? "Manage in Users & numbers" : `Assign in area code ${$("#setupAreaCode").value.trim() || "not selected"}`)],
    ["Workspace", workspace],
    ["Starts at login", $("#setupLaunchAtLogin").checked ? "Yes" : "No"]
  ];
  $("#setupReview").innerHTML = rows.map(([label, value]) => `<div><span>${escapeHtml(label)}</span><b>${escapeHtml(value)}</b></div>`).join("");
}

function openOnboarding() {
  if (!state.desktop?.isDesktopApp) return;
  const desktop = state.desktop || {};
  $("#setupOpenAIModel").value = desktop.openaiModel || "gpt-5.4-nano";
  $("#setupPhoneMode").value = desktop.phoneMode || "managed";
  $("#setupControlPlaneUrl").value = desktop.controlPlaneUrl || "https://voice.gitpixelpush.com";
  $("#setupPublicUrl").value = desktop.publicBaseUrl || "";
  $("#setupLaunchAtLogin").checked = desktop.launchAtLogin !== false;
  const owner = state.users?.[0];
  if (owner) {
    $("#setupOwnerName").value = owner.name || ""; $("#setupOwnerId").value = owner.id || "";
    $("#setupCaller").value = owner.allowedCallers?.[0] || ""; $("#setupWorkspace").value = owner.workspaceRoot || "";
    $("#setupNotify").value = owner.notifyChannel || "none"; $("#setupNotifyTo").value = owner.notifyTo || "";
  }
  $("#setupOpenAIKey").placeholder = desktop.openaiConfigured ? "Saved securely — leave blank to keep it" : "sk-…";
  $("#setupTwilioSid").placeholder = desktop.twilioConfigured ? "Saved securely — leave blank to keep it" : "AC…";
  $("#setupTwilioToken").placeholder = desktop.twilioConfigured ? "Saved securely — leave blank to keep it" : "Paste token";
  $("#setupTunnelToken").placeholder = desktop.tunnelTokenConfigured ? "Saved securely — leave blank to keep it" : "Paste Cloudflare tunnel token";
  $("#setupEnrollmentCode").placeholder = desktop.managedConfigured ? "Mac already enrolled" : "Enter the installation invitation code";
  syncSetupPhoneFields();
  setOnboardingStep(desktop.onboardingComplete ? 1 : 0);
  if (!$("#onboardingDialog").open) $("#onboardingDialog").showModal();
}

function validateOnboardingStep() {
  if (onboardingStep === 0 && !$("#legalAcknowledge").checked) return "Please acknowledge the safety and legal notice.";
  if (onboardingStep === 1) {
    const mode = $("#setupPhoneMode").value;
    if (mode === "managed") {
      if (!$("#setupControlPlaneUrl").value.trim().startsWith("https://")) return "Enter the secure CallPilot service URL.";
      if (!state.desktop?.managedConfigured && !$("#setupEnrollmentCode").value.trim()) return "Enter the installation invitation code.";
    } else {
      const keyReady = $("#setupOpenAIKey").value.trim() || state.desktop?.openaiConfigured;
      if (!keyReady) return "Add an OpenAI API key for reasoning and speech.";
    }
    if (mode !== "browser" && mode !== "managed") {
      if (!($("#setupTwilioSid").value.trim() && $("#setupTwilioToken").value.trim()) && !state.desktop?.twilioConfigured) return "Add the Twilio Account SID and auth token, or select browser-only mode.";
      if (!$("#setupPublicUrl").value.trim() && !state.desktop?.tunnelConfigured) return "Add the stable HTTPS Cloudflare Tunnel URL.";
      if (!$("#setupTunnelToken").value.trim() && !state.desktop?.tunnelTokenConfigured) return "Add the Cloudflare Tunnel token so the app can keep the phone endpoint online.";
    }
  }
  if (onboardingStep === 2 && !state.users?.length && !onboardingUserCreated) {
    if (!$("#setupOwnerName").value.trim()) return "Enter the owner's name.";
    if (!/^[a-z0-9_-]{2,40}$/.test($("#setupOwnerId").value.trim())) return "Enter a valid profile ID.";
    if (!/^\+[1-9]\d{7,14}$/.test($("#setupCaller").value.trim())) return "Enter the calling phone in E.164 format, such as +13125550101.";
    if (!/^\d{4,12}$/.test($("#setupPin").value)) return "Choose a 4–12 digit spoken PIN.";
    if (!$("#setupWorkspace").value.trim()) return "Choose the workspace CallPilot may access.";
    if ($("#setupNotify").value === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test($("#setupNotifyTo").value.trim())) return "Enter a valid completion-notification email.";
    if ($("#setupPhoneMode").value !== "browser" && !/^\d{3}$/.test($("#setupAreaCode").value.trim())) return "Enter a three-digit US area code for the personal number.";
    if ($("#setupPhoneMode").value !== "browser" && !$("#setupPurchaseConsent").checked) return "Approve assigning or purchasing the dedicated Twilio number.";
  }
  return "";
}

async function finishOnboarding() {
  const mode = $("#setupPhoneMode").value;
  const payload = {
    onboardingComplete: false, openaiApiKey: $("#setupOpenAIKey").value.trim(), openaiModel: $("#setupOpenAIModel").value,
    twilioAccountSid: $("#setupTwilioSid").value.trim(), twilioAuthToken: $("#setupTwilioToken").value.trim(),
    publicBaseUrl: $("#setupPublicUrl").value.trim(), controlPlaneUrl: $("#setupControlPlaneUrl").value.trim(), phoneMode: mode, speechProvider: "openai",
    cloudflareTunnelToken: $("#setupTunnelToken").value.trim(),
    googleClientId: $("#setupGoogleId").value.trim(), googleClientSecret: $("#setupGoogleSecret").value.trim(), launchAtLogin: $("#setupLaunchAtLogin").checked
  };
  await api("/api/desktop/settings", { method: "POST", body: JSON.stringify(payload) });
  if (!state.users?.length && !onboardingUserCreated) {
    const caller = $("#setupCaller").value.trim(); const notifyChannel = $("#setupNotify").value;
    const notifyTo = $("#setupNotifyTo").value.trim() || (notifyChannel === "sms" ? caller : "");
    const user = {
      id: $("#setupOwnerId").value.trim(), name: $("#setupOwnerName").value.trim(), workspaceRoot: $("#setupWorkspace").value.trim(),
      allowedCallers: [caller], pin: $("#setupPin").value, notifyChannel, notifyTo, model: $("#setupOpenAIModel").value
    };
    if (mode === "browser") await api("/api/users", { method: "POST", body: JSON.stringify({ ...user, phoneNumber: "", enabled: true }) });
    else {
      const result = await api("/api/users/quick-onboard", { method: "POST", body: JSON.stringify({
        ...user, requestId: onboardingRequestId, areaCode: $("#setupAreaCode").value.trim(), confirmPurchase: $("#setupPurchaseConsent").checked,
        enrollmentCode: mode === "managed" ? $("#setupEnrollmentCode").value.trim() : ""
      }) });
      setupProvisionedNumber = result.phoneNumber;
    }
    onboardingUserCreated = true;
  }
  await api("/api/desktop/settings", { method: "POST", body: JSON.stringify({ ...payload, onboardingComplete: true }) });
  $("#onboardingNext").disabled = true; $("#onboardingBack").disabled = true; $("#onboardingNext").textContent = "Restarting…";
  await api("/api/desktop/restart", { method: "POST", body: "{}" });
}

$("#onboardingForm").addEventListener("submit", (event) => event.preventDefault());
$("#openOnboarding").addEventListener("click", openOnboarding);
$("#closeOnboarding").addEventListener("click", () => $("#onboardingDialog").close());
$("#onboardingBack").addEventListener("click", () => setOnboardingStep(onboardingStep - 1));
$("#onboardingNext").addEventListener("click", async () => {
  const error = validateOnboardingStep(); if (error) { $("#onboardingError").textContent = error; return; }
  if (onboardingStep < 4) return setOnboardingStep(onboardingStep + 1);
  try { await finishOnboarding(); } catch (error) { $("#onboardingError").textContent = error.message; $("#onboardingNext").disabled = false; }
});
document.querySelectorAll("[data-onboarding-step]").forEach((button) => button.addEventListener("click", () => { const target = Number(button.dataset.onboardingStep); if (target < onboardingStep) setOnboardingStep(target); }));
$("#setupOwnerName").addEventListener("input", () => { if (!$("#setupOwnerId").dataset.edited) $("#setupOwnerId").value = ownerSlug($("#setupOwnerName").value); });
$("#setupOwnerId").addEventListener("input", () => { $("#setupOwnerId").dataset.edited = "true"; });
function syncSetupPhoneFields() {
  const needsNumber = $("#setupPhoneMode").value !== "browser" && !state.users?.length;
  $("#setupAreaCodeField").hidden = !needsNumber; $("#setupPurchaseField").hidden = !needsNumber;
  $("#selfHostedFields").hidden = ["managed", "browser"].includes($("#setupPhoneMode").value);
}
$("#setupPhoneMode").addEventListener("change", () => { syncSetupPhoneFields(); if (onboardingStep === 4) renderSetupReview(); });
$("#setupCaller").addEventListener("input", () => { if (!$("#setupAreaCode").dataset.edited) $("#setupAreaCode").value = callerAreaCode($("#setupCaller").value); });
$("#setupAreaCode").addEventListener("input", () => { $("#setupAreaCode").dataset.edited = "true"; });
$("#chooseWorkspace").addEventListener("click", async () => { try { const result = await api("/api/desktop/choose-directory", { method: "POST", body: "{}" }); if (result.path) $("#setupWorkspace").value = result.path; } catch (error) { $("#onboardingError").textContent = error.message; } });
