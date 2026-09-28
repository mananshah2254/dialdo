let state = { tasks: [], tools: [], users: [], usage: { totals: {}, byUser: [], projection: {} }, setup: {}, permissions: {}, billing: null, account: { signedIn: false }, googleConnection: { available: false, connected: false, pending: false }, desktop: { isDesktopApp: false }, update: null };
let demoTaskId = null;
let numberUserId = null;
let pendingNumber = null;
let onboardingStep = 0;
let onboardingPrompted = false;
let quickUserRequestId = crypto.randomUUID();
let onboardingRequestId = crypto.randomUUID();
let setupProvisionedNumber = "";
let activeToolFilter = "popular";
let needsSetupRestart = false;
let managedSettingsSaved = false;
let billingCheckoutUrl = "";
let billingCheckoutAccountId = "";
let billingCheckoutExpiresAt = 0;
let billingPollingUntil = 0;
let billingRefreshInFlight = false;
let billingActionInFlight = false;
let onboardingActionInFlight = false;
const $ = (selector) => document.querySelector(selector);

function paidSubscriptionReady() {
  // A checkout redirect or an old launch/trial allowance is not proof of payment.
  return state.billing?.allowed === true && state.billing?.state === "active";
}

function monthlySubscriptionPrice() {
  return new Intl.NumberFormat("en-US", {
    style: "currency", currency: String(state.billing?.currency || "usd").toUpperCase(),
    minimumFractionDigits: 2, maximumFractionDigits: 2
  }).format(Number(state.billing?.monthlyPriceCents || 999) / 100);
}

function nextOnboardingStep() {
  if (!state.account?.signedIn) return 0;
  if (!paidSubscriptionReady()) return 1;
  return state.users?.some((user) => user.phoneNumber) ? 3 : 2;
}

function escapeHtml(value = "") {
  return String(value).replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[char]);
}

function showView(id) {
  document.querySelectorAll(".view,.nav").forEach((el) => el.classList.remove("active"));
  $(`#${id}`)?.classList.add("active");
  $(`.nav[data-view='${id}']`)?.classList.add("active");
  $("h1").textContent = ({ home: "Command center", calls: "Call history", users: "Users & numbers", costs: "Usage & costs", tools: "Capabilities", setup: "Setup" })[id] || "DialDo";
}

function money(value, digits = 2) { return `$${Number(value || 0).toFixed(digits)}`; }
function notify(message, error = false) { const toast = $("#toast"); toast.textContent = message; toast.style.borderColor = error ? "#71303c" : "#31404e"; toast.classList.add("show"); setTimeout(() => toast.classList.remove("show"), 2500); }
async function api(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { "content-type": "application/json", ...(options.headers || {}) } });
  const value = await response.json();
  if (!response.ok) {
    const error = new Error(value.error || `Request failed (${response.status})`);
    error.status = response.status; error.data = value;
    throw error;
  }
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
  document.body.classList.toggle("desktop-app", Boolean(state.desktop?.isDesktopApp));
  const selectedUser = users.find((user) => user.id === $("#userSelect")?.value) || users[0];
  $("#phone").textContent = selectedUser?.phoneNumber || `${users.length} profile${users.length === 1 ? "" : "s"} — number pending`;
  $("#agentMode").textContent = state.mode === "ai" ? "AI" : "Demo";
  $("#modelState").textContent = state.mode === "ai" ? "Reasoning online" : "No API key";
  $("#completedCount").textContent = tasks.filter((task) => task.status === "completed").length;
  $("#clearHistory").hidden = tasks.length === 0;
  $("#userCount").textContent = users.filter((user) => user.enabled).length;
  $("#spendTotal").textContent = money(usage.totals?.estimatedUsd, 4);
  $("#endpoint").textContent = state.publicUrl ? `${state.publicUrl}/twilio/voice` : "Not configured";
  $("#pipeline").textContent = `${state.phoneMode || "browser"} · ${state.speechProvider || "demo"}`;
  $("#callerCount").textContent = users.length ? `${users.length} personal number profile${users.length === 1 ? "" : "s"}` : "No user profiles yet";
  const googleConnection = state.googleConnection || {};
  $("#googleConnect").textContent = googleConnection.pending ? "Connecting…" : googleConnection.connected ? "Reconnect Google" : googleConnection.available ? "Connect Google" : "Unavailable";
  $("#googleConnect").href = "#";
  $("#googleConnect").setAttribute("aria-disabled", String(!selectedUser || !googleConnection.available || googleConnection.pending));
  $("#googleDisconnect").hidden = !googleConnection.connected;
  const select = $("#userSelect");
  if (select) { const selected = select.value; select.innerHTML = users.map((user) => `<option value="${escapeHtml(user.id)}" ${user.id === selected ? "selected" : ""}>${escapeHtml(user.name)}</option>`).join(""); }

  $("#activityList").innerHTML = tasks.length ? tasks.slice(0, 4).map((task) => `
    <div class="activity-row"><span class="task-icon">${task.tool?.includes("file") ? "⌕" : task.tool?.includes("web") ? "↗" : "⌁"}</span>
    <div><b>${escapeHtml(task.title)}</b><small>${escapeHtml(task.caller)} · ${when(task.updatedAt)}</small></div><span class="badge ${task.status}">${escapeHtml(task.status.replaceAll("_", " "))}</span></div>`).join("") : `<div class="empty"><span>◌</span><p>No calls yet</p><small>Place a call or try the simulator.</small></div>`;

  $("#taskTable").innerHTML = `<div class="table-row head"><div>REQUEST</div><div>CALLER / USER</div><div>TIME / OPENAI</div><div>STATUS</div></div>` + (tasks.length ? tasks.map((task) => `
    <div class="table-row"><div><b>${escapeHtml(task.title)}</b></div><span>${escapeHtml(task.caller)}${task.userId ? ` · ${escapeHtml(task.userId)}` : ""}</span><span>${when(task.createdAt)}${task.usage ? ` · $${Number(task.usage.estimatedUsd).toFixed(4)}` : ""}</span><div><span class="badge ${task.status}">${escapeHtml(task.status.replaceAll("_", " "))}</span></div></div>`).join("") : `<div class="empty"><p>No tasks recorded</p></div>`);

  renderTools();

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
  }).join("") : `<article class="card empty"><span>◉</span><p>No user profiles</p><small>Add the first user to create a personal voice agent.</small></article>`;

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
    [state.managed ? "Device relay" : "Public tunnel", state.managed ? state.relayConnected : state.setup?.tunnel, state.managed ? "Outbound encrypted connection" : "Webhooks"], ["Google tools", googleConnection.connected, googleConnection.available ? "Email & calendar · optional" : "Connector unavailable"],
    ["Accessibility", state.permissions?.accessibility, "Mac control"], ["Production", state.setup?.production, "Security mode"]
  ];
  $("#healthGrid").innerHTML = health.map(([name, ok, detail]) => `<div class="health-item ${ok ? "ok" : ""}"><i></i><b>${name}</b><small>${ok ? "Ready" : "Not configured"} · ${detail}</small></div>`).join("");

  const permissions = [
    ["Accessibility", state.permissions?.accessibility, "Typing & clicking"],
    ["Downloads", state.permissions?.downloads, "Read & write"],
    ["Desktop", state.permissions?.desktop, "Read & write"],
    ["Application control", state.permissions?.automation, "Finder & supported apps"],
    ["Screen recording", state.permissions?.screenRecording, "Visual fallback" ]
  ];
  $("#permissionGrid").innerHTML = permissions.map(([name, ok, detail]) => `<div class="permission-item ${ok ? "ok" : ""}"><i></i><div><b>${escapeHtml(name)}</b><small>${ok ? "Ready" : ok === null ? "Approve in Settings" : "Permission needed"} · ${escapeHtml(detail)}</small></div></div>`).join("");
  renderPermissionGuide();
  $("#nodeExecutable").textContent = state.permissions?.nodeExecutable ? `Grant access to: ${state.permissions.nodeExecutable}` : "Checking the local service executable…";
  $("#desktopSetupCard").hidden = !state.desktop?.isDesktopApp;
  renderSetupSummary(users);
  renderBilling();
  renderUpdate();
  if ($("#onboardingDialog")?.open && onboardingStep === 1) renderOnboardingBilling();
  if ($("#onboardingDialog")?.open && onboardingStep === 3) renderOnboardingPermissionState();
  const needsPermissionReview = state.desktop?.onboardingComplete && users.length > 0 && state.permissions?.accessibility === false;
  const needsAccount = state.desktop?.isDesktopApp && state.managed && !state.account?.signedIn;
  const needsSubscription = state.desktop?.isDesktopApp && state.managed && state.account?.signedIn && !paidSubscriptionReady();
  if (state.desktop?.isDesktopApp && (needsAccount || needsSubscription || !state.desktop?.onboardingComplete || !users.length || needsPermissionReview) && !onboardingPrompted) {
    onboardingPrompted = true; setTimeout(() => openOnboarding(), 250);
  }
}

function toolCategory(name) {
  if (/file|document|spreadsheet|read_|dictate|summarize/.test(name)) return "files";
  if (/email|sms|calendar|google_drive/.test(name)) return "communication";
  if (/web|browser|youtube|research|download/.test(name)) return "web";
  if (/application|computer|desktop|macos|open_item|open_files/.test(name)) return "apps";
  return "automation";
}

function toolLabel(name) {
  const labels = {
    visual_computer_task: "Use unfamiliar apps", browser_automation: "Control websites", computer_action: "Control keyboard & mouse",
    macos_system_control: "Control Mac settings", emergency_lockdown: "Emergency lock", run_workflow: "Run saved routines",
    research_to_document: "Research into a document", research_to_spreadsheet: "Research into a spreadsheet",
    download_application_installer: "Download an app", inspect_desktop_state: "Check what is open", completion_check: "Verify the result"
  };
  return labels[name] || name.replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function toolRequirement(name) {
  if (["create_calendar_event", "upload_google_drive"].includes(name)) return "Google connection";
  if (name === "send_email") return "Google or Apple Mail";
  if (name === "send_sms") return "Assigned SMS number";
  if (name === "check_task_status") return "Screen Recording + SMS";
  if (["visual_computer_task", "send_whatsapp_file"].includes(name)) return "Accessibility + Screen Recording";
  if (["computer_action", "inspect_desktop_state", "macos_system_control"].includes(name)) return "Accessibility";
  if (["play_youtube", "web_search", "browser_automation"].includes(name)) return "Chrome + internet";
  if (name === "download_application_installer") return "Internet; Discord only";
  if (["research_to_document", "research_to_spreadsheet"].includes(name)) return "Internet + AI allowance";
  return "";
}

function renderTools() {
  const search = $("#toolSearch")?.value.trim().toLowerCase() || "";
  const popular = new Set(["find_files", "summarize_document", "open_application", "visual_computer_task", "browser_automation", "play_youtube", "send_email", "create_calendar_event", "macos_system_control", "emergency_lockdown", "run_workflow", "research_to_spreadsheet"]);
  const tools = (state.tools || []).map((tool) => ({ ...tool, category: toolCategory(tool.name) })).filter((tool) => {
    const categoryMatch = activeToolFilter === "popular" ? (search ? true : popular.has(tool.name)) : tool.category === activeToolFilter;
    return categoryMatch && (!search || `${toolLabel(tool.name)} ${tool.description}`.toLowerCase().includes(search));
  });
  $("#installedToolCount").textContent = (state.tools || []).length;
  $("#toolGrid").innerHTML = tools.map((tool) => {
    const needsConfirmation = tool.risk !== "read";
    const requirement = toolRequirement(tool.name);
    return `<article class="card tool-card" data-category="${tool.category}"><div class="tool-icon ${tool.category}">${({ files: "▤", apps: "⌘", web: "↗", communication: "◌", automation: "✦" })[tool.category]}</div><div class="tool-copy"><small>${escapeHtml(tool.category)}</small><h3>${escapeHtml(toolLabel(tool.name))}</h3><p>${escapeHtml(tool.description.replace(/\s*Read-only\.?$/i, ""))}</p></div><span class="tool-safety ${needsConfirmation ? "confirm" : "auto"}">${needsConfirmation ? "One confirmation" : "Automatic"}${requirement ? ` · ${escapeHtml(requirement)}` : ""}</span></article>`;
  }).join("");
  $("#toolEmpty").hidden = tools.length > 0;
}

function renderSetupSummary(users) {
  const user = users[0]; const permissionsReady = Boolean(state.permissions?.accessibility && state.permissions?.automation);
  $("#setupNumberStatus").textContent = user?.phoneNumber || "Not assigned";
  $("#setupCallerStatus").textContent = user?.allowedCallers?.[0] || "Not added";
  $("#setupRelayStatus").textContent = state.relayConnected ? "Connected" : state.managed ? "Connecting" : "Local mode";
  $("#setupPermissionStatus").textContent = permissionsReady ? "Ready" : "Action needed";
  [["#setupNumberCheck", Boolean(user?.phoneNumber)], ["#setupCallerCheck", Boolean(user?.allowedCallers?.length)], ["#setupRelayCheck", Boolean(state.relayConnected || !state.managed)], ["#setupPermissionCheck", permissionsReady]].forEach(([selector, ready]) => {
    $(selector).className = ready ? "ready" : "needed"; $(selector).textContent = ready ? "✓" : "!";
  });
  if (!state.account?.signedIn && state.managed) {
    $("#setupHeroTitle").textContent = "Sign in to your DialDo account";
    $("#setupHeroText").textContent = "Your Google account keeps your personal number and subscription connected across reinstalls.";
    $("#openOnboarding").textContent = "Continue with Google";
  } else if (state.managed && !paidSubscriptionReady()) {
    $("#setupHeroTitle").textContent = "Activate your DialDo subscription";
    $("#setupHeroText").textContent = "Sign in, subscribe securely, and keep your personal number and payment linked to this account.";
    $("#openOnboarding").textContent = "Review subscription";
  } else if (state.desktop?.onboardingComplete && user?.phoneNumber) {
    $("#setupHeroTitle").textContent = "This Mac is connected";
    $("#setupHeroText").textContent = "Your number, caller protection, and secure connection are configured.";
    $("#openOnboarding").textContent = "Review access";
  } else {
    $("#setupHeroTitle").textContent = "Finish connecting this Mac";
    $("#setupHeroText").textContent = "Choose your allowed caller and voice PIN, then approve Mac permissions.";
    $("#openOnboarding").textContent = "Continue setup";
  }
}

function renderBilling() {
  const card = $("#billingCard"); if (!card) return;
  const billing = state.billing;
  card.hidden = !(state.desktop?.isDesktopApp && state.managed && billing);
  if (!billing) return;
  const labels = { active: "ACTIVE", grace: "PAYMENT DUE", inactive: "ACTION REQUIRED" };
  $("#billingBadge").textContent = labels[billing.state] || "DIALDO PERSONAL";
  $("#billingTitle").textContent = paidSubscriptionReady() ? "DialDo Personal is active" : billing.hasSubscription ? "Your subscription needs attention" : "Activate DialDo Personal";
  const monthlyPrice = monthlySubscriptionPrice();
  const price = $("#billingPrice");
  if (price) price.textContent = monthlyPrice;
  const accountEmail = state.account?.account?.email;
  const message = paidSubscriptionReady()
    ? billing.cancelAtPeriodEnd ? "Your subscription is paid and active until the end of its current billing period. Renewal is canceled." : "Your paid subscription is active. Manage payment details or cancel below."
    : `${monthlyPrice}/month for your personal number and Mac agent. Payment is required before activation; no free trial.`;
  $("#billingMessage").textContent = `${message}${accountEmail ? ` Signed in as ${accountEmail}; payment stays with this account.` : ""}`;
  const limits = billing.limits || {}; const usage = billing.usage || {};
  $("#billingCallUsage").textContent = `${Math.ceil(Number(usage.callSeconds || 0) / 60)} / ${limits.callMinutes || 60} call min`;
  const aiBudget = billing.aiBudget || {};
  $("#billingAiUsage").textContent = `${Number(usage.aiRequests || 0).toLocaleString()} / ${Number(limits.aiRequests || 1000).toLocaleString()} AI requests · $${Number(aiBudget.spentUsd || usage.aiEstimatedUsd || 0).toFixed(2)} / $${Number(aiBudget.limitUsd || limits.aiUsd || 3).toFixed(2)}`;
  $("#billingSmsUsage").textContent = `${Number(usage.smsMessages || 0)} / ${limits.smsMessages || 50} messages`;
  if (!billing.configured) {
    $("#billingMessage").textContent = "Secure billing is temporarily unavailable. Please try again later; no new subscription can be activated here until billing is restored.";
    $("#billingAction").textContent = "Billing unavailable";
    $("#billingAction").disabled = true;
  } else {
    $("#billingAction").disabled = billingActionInFlight;
    $("#billingAction").textContent = billing.hasSubscription ? "Manage billing" : `Subscribe for ${monthlyPrice}/month`;
  }
}

function formatBytes(value) {
  const bytes = Number(value || 0);
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes >= 100 * 1024 * 1024 ? 0 : 1)} MB`;
}

function renderUpdate() {
  const card = $("#updateCard");
  if (!card) return;
  const update = state.update;
  card.hidden = !state.desktop?.isDesktopApp || !update?.supported;
  if (card.hidden) return;

  const phase = update.phase || "idle";
  const active = ["checking", "downloading"].includes(phase);
  const percent = Math.max(0, Math.min(100, Number(update.percent || 0)));
  const title = {
    idle: "Keep DialDo current",
    checking: "Checking for updates…",
    "up-to-date": "DialDo is up to date",
    available: `DialDo ${update.availableVersion || ""} is available`,
    downloading: `Downloading DialDo ${update.availableVersion || ""}`,
    downloaded: "Update ready to install",
    error: "The update could not finish"
  }[phase] || "Software update";
  const actionLabel = {
    idle: "Check for updates",
    checking: "Checking…",
    "up-to-date": "Check again",
    available: "Download update",
    downloading: `${Math.round(percent)}% downloaded`,
    downloaded: "Restart and update",
    error: update.availableVersion ? "Try download again" : "Try again"
  }[phase] || "Check for updates";

  card.dataset.phase = phase;
  $("#updateTitle").textContent = title.trim();
  $("#updateMessage").textContent = update.message || "Updates are signed and verified before installation.";
  $("#updateVersion").textContent = update.availableVersion
    ? `v${update.currentVersion} → v${update.availableVersion}`
    : `v${update.currentVersion}`;
  $("#updateIcon").textContent = phase === "downloaded" ? "✓" : phase === "error" ? "!" : "↻";
  $("#updateAction").textContent = actionLabel;
  $("#updateAction").disabled = active;
  $("#updateSecondary").hidden = phase !== "downloaded";
  $("#updateProgress").hidden = phase !== "downloading";
  $("#updateProgressBar").style.width = `${percent}%`;
  const speed = update.bytesPerSecond ? ` · ${formatBytes(update.bytesPerSecond)}/s` : "";
  const size = update.total ? `${formatBytes(update.transferred)} of ${formatBytes(update.total)}` : "Preparing download…";
  $("#updateProgressText").textContent = `${size}${speed}`;
}

let updateRefreshInFlight = false;
async function refreshUpdateStatus() {
  if (!state.desktop?.isDesktopApp || updateRefreshInFlight) return;
  updateRefreshInFlight = true;
  try {
    const result = await api("/api/desktop/update");
    state.update = result.update;
    renderUpdate();
  } catch {
    // The main refresh handles connection errors. Update polling stays unobtrusive.
  } finally {
    updateRefreshInFlight = false;
  }
}

async function refresh() {
  try {
    const [nextState, permissions, billing, account, updateResult] = await Promise.all([
      api("/api/state"),
      api("/api/permissions").catch(() => ({})),
      api("/api/billing").catch(() => null),
      api("/api/account").catch(() => ({ signedIn: false })),
      api("/api/desktop/update").catch(() => null)
    ]);
    const selectedId = nextState.users?.find((user) => user.id === $("#userSelect")?.value)?.id || nextState.users?.[0]?.id;
    const googleConnection = selectedId
      ? await api(`/api/google/status?user=${encodeURIComponent(selectedId)}`).catch((error) => ({ available: false, connected: false, pending: false, error: error.message }))
      : { available: Boolean(nextState.googleConfigured), connected: false, pending: false };
    state = { ...nextState, permissions, billing, account, googleConnection, update: updateResult?.update || null };
    render();
  }
  catch { $("#connectionText").textContent = "Agent disconnected"; $(".status .dot").style.background = "#ff7185"; }
}

$("#updateAction")?.addEventListener("click", async () => {
  const button = $("#updateAction");
  const phase = state.update?.phase || "idle";
  if (["checking", "downloading"].includes(phase)) return;
  button.disabled = true;
  try {
    if (phase === "downloaded") {
      button.textContent = "Restarting…";
      await api("/api/desktop/update/install", { method: "POST", body: "{}" });
      return;
    }
    const shouldDownload = phase === "available" || (phase === "error" && state.update?.availableVersion);
    const result = await api(shouldDownload ? "/api/desktop/update/download" : "/api/desktop/update/check", { method: "POST", body: "{}" });
    state.update = result.update;
    renderUpdate();
  } catch (error) {
    notify(error.message, true);
    await refreshUpdateStatus();
  } finally {
    if (state.update?.phase !== "downloaded") button.disabled = ["checking", "downloading"].includes(state.update?.phase);
  }
});

$("#updateSecondary")?.addEventListener("click", () => {
  notify("The update will remain ready until you restart DialDo.");
  showView("home");
});

setInterval(() => {
  if (!state.desktop?.isDesktopApp) return;
  const active = ["checking", "downloading"].includes(state.update?.phase);
  if (active || Date.now() % 30_000 < 3_000) void refreshUpdateStatus();
}, 2_500);

$("#billingAction")?.addEventListener("click", async () => {
  if (billingActionInFlight) return;
  billingActionInFlight = true;
  renderBilling();
  try {
    if (!state.account?.signedIn) { openOnboarding(); return; }
    await openSubscriptionCheckout();
    if (!paidSubscriptionReady()) { openOnboarding(); setOnboardingStep(1); }
  } catch (error) { notify(error.message, true); }
  finally { billingActionInFlight = false; renderBilling(); }
});

$("#googleConnect")?.addEventListener("click", async (event) => {
  event.preventDefault();
  const user = (state.users || []).find((item) => item.id === $("#userSelect")?.value) || state.users?.[0];
  if (!user) return notify("Create your DialDo profile first.", true);
  if (!state.googleConnection?.available) return notify("Google email and calendar access is not available on this installation.", true);
  if (state.googleConnection?.pending) return notify("Finish the Google window that is already open.");
  try {
    state.googleConnection = { ...state.googleConnection, pending: true, error: undefined }; render();
    const result = await api("/api/google/start", { method: "POST", body: JSON.stringify({ userId: user.id }) });
    window.open(result.url, "_blank", "noopener");
    notify("Approve Email, Calendar, and app-created Drive file access in Google.");
    for (let attempt = 0; attempt < 120; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const connection = await api(`/api/google/status?user=${encodeURIComponent(user.id)}`);
      state.googleConnection = connection; render();
      if (connection.connected) { notify("Google email and calendar connected."); return; }
      if (!connection.pending && connection.error) throw new Error(connection.error);
    }
    throw new Error("Google connection timed out. Try again.");
  } catch (error) {
    state.googleConnection = { ...state.googleConnection, pending: false, error: error.message }; render(); notify(error.message, true);
  }
});

$("#googleDisconnect")?.addEventListener("click", async () => {
  const user = (state.users || []).find((item) => item.id === $("#userSelect")?.value) || state.users?.[0];
  if (!user) return;
  try {
    await api("/api/google", { method: "DELETE", body: JSON.stringify({ userId: user.id }) });
    state.googleConnection = { available: true, connected: false, pending: false }; render();
    notify("Google email and calendar disconnected.");
  } catch (error) { notify(error.message, true); }
});

document.querySelectorAll(".nav").forEach((button) => button.addEventListener("click", () => showView(button.dataset.view)));
document.querySelectorAll("[data-view-target]").forEach((button) => button.addEventListener("click", () => showView(button.dataset.viewTarget)));
document.querySelectorAll("[data-close]").forEach((button) => button.addEventListener("click", () => $(`#${button.dataset.close}`).close()));
$("#toolSearch")?.addEventListener("input", renderTools);
document.querySelectorAll("[data-tool-filter]").forEach((button) => button.addEventListener("click", () => {
  activeToolFilter = button.dataset.toolFilter;
  document.querySelectorAll("[data-tool-filter]").forEach((item) => item.classList.toggle("active", item === button));
  renderTools();
}));
async function requestPermission(pane) {
  try {
    const result = await api("/api/permissions/open", { method: "POST", body: JSON.stringify({ pane }) });
    const labels = { accessibility: "Accessibility", automation: "Application Control", screenRecording: "Screen Recording", fullDisk: "Full Disk Access" };
    const granted = pane === "accessibility" ? result.accessibility : pane === "automation" ? result.automation : pane === "screenRecording" ? result.screenRecording : false;
    notify(granted ? `${labels[pane]} is enabled.` : `Approve DialDo in ${labels[pane] || "System Settings"}, then return here.`);
    setTimeout(refresh, 1500);
  } catch (error) { notify(error.message, true); }
}

function renderPermissionGuide() {
  const recommended = [["accessibility", state.permissions?.accessibility], ["automation", state.permissions?.automation], ["screenRecording", state.permissions?.screenRecording]];
  const completed = recommended.filter(([, ready]) => ready === true).length;
  const next = recommended.find(([, ready]) => ready !== true)?.[0];
  document.querySelectorAll("[data-permission-progress]").forEach((node) => { node.textContent = `${completed} of ${recommended.length} recommended permissions ready`; });
  document.querySelectorAll("[data-permission-guide]").forEach((button) => {
    button.dataset.nextPermission = next || "";
    button.disabled = !next;
    button.textContent = next ? `${completed ? "Continue" : "Start"} access setup` : "Recommended access ready";
  });
}

document.querySelectorAll("[data-permission]").forEach((button) => button.addEventListener("click", () => requestPermission(button.dataset.permission)));
document.querySelectorAll("[data-permission-guide]").forEach((button) => button.addEventListener("click", () => {
  if (button.dataset.nextPermission) void requestPermission(button.dataset.nextPermission);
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
  $("#quickUserModel").value = "gpt-5.6-terra";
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
  $("#userModel").value = ["gpt-5.6-terra", "gpt-5.6-luna"].includes(user?.model) ? user.model : "gpt-5.6-terra";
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
$("#userSelect").addEventListener("change", () => { demoTaskId = null; void refresh(); });

$("#clearHistory").addEventListener("click", async () => {
  if (!window.confirm("Clear all local call and task history? This cannot be undone.")) return;
  try {
    const result = await api("/api/tasks", { method: "DELETE" });
    state.tasks = []; state.usage = { ...state.usage, totals: {}, byUser: [] }; demoTaskId = null;
    render(); notify(`${result.deleted || 0} history record${result.deleted === 1 ? "" : "s"} cleared`);
  } catch (error) { notify(error.message, true); }
});

function ownerSlug(value) { return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40); }

const managedGateway = "https://voice.gitpixelpush.com";

function normalizeCallerNumber(value) {
  const raw = value.trim(); const digits = raw.replace(/\D/g, "");
  if (raw.startsWith("+") && digits.length >= 8 && digits.length <= 15 && !digits.startsWith("0")) return `+${digits}`;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return "";
}

function managedDesktopPayload(onboardingComplete) {
  return {
    onboardingComplete,
    openaiModel: "gpt-5.6-terra",
    phoneMode: "managed",
    controlPlaneUrl: managedGateway,
    speechProvider: "openai",
    launchAtLogin: true
  };
}

function renderOnboardingPermissionState() {
  const accessibility = state.permissions?.accessibility;
  const homeFolders = state.permissions?.downloads && state.permissions?.desktop;
  $("#setupPermissionAccessibility").textContent = accessibility ? "Ready" : "Required";
  $("#setupPermissionAccessibility").className = accessibility ? "ready" : "needed";
  $("#setupPermissionAppManagement").textContent = state.permissions?.automation ? "Ready" : "Required";
  $("#setupPermissionAppManagement").className = state.permissions?.automation ? "ready" : "needed";
  $("#setupPermissionFiles").textContent = homeFolders ? "Home folders ready" : "Review";
  $("#setupPermissionFiles").className = homeFolders ? "ready" : "needed";
  $("#setupPermissionScreen").textContent = state.permissions?.screenRecording ? "Ready" : "Recommended";
  $("#setupPermissionScreen").className = state.permissions?.screenRecording ? "ready" : "needed";
  renderPermissionGuide();
}

function setOnboardingStep(step) {
  onboardingStep = Math.min(Math.max(step, 0), 3);
  document.querySelectorAll(".onboarding-panel").forEach((panel) => panel.classList.toggle("active", Number(panel.dataset.panel) === onboardingStep));
  document.querySelectorAll("[data-onboarding-step]").forEach((item) => {
    const active = Number(item.dataset.onboardingStep) === onboardingStep;
    item.classList.toggle("active", active);
    if (active) item.setAttribute("aria-current", "step"); else item.removeAttribute("aria-current");
  });
  $("#onboardingNext").textContent = onboardingStep === 0 ? "Continue with Google" : onboardingStep === 1 ? "Review subscription" : onboardingStep === 2 ? "Claim my number" : needsSetupRestart ? "Finish & restart" : "Done";
  $("#onboardingError").textContent = "";
  if (onboardingStep === 1) {
    $("#subscriptionAccountName").textContent = state.account?.account?.name || "Google account";
    $("#subscriptionAccountEmail").textContent = state.account?.account?.email || "";
    renderOnboardingBilling();
  }
  if (onboardingStep === 2) {
    $("#setupAccountName").textContent = state.account?.account?.name || "Google account";
    $("#setupAccountEmail").textContent = state.account?.account?.email || "";
  }
  if (onboardingStep === 3) {
    $("#setupPersonalNumber").textContent = setupProvisionedNumber || state.users?.[0]?.phoneNumber || "Number pending";
    renderOnboardingPermissionState();
  }
}

function openOnboarding() {
  if (!state.desktop?.isDesktopApp) return;
  setupProvisionedNumber = state.users?.[0]?.phoneNumber || setupProvisionedNumber;
  setOnboardingStep(nextOnboardingStep());
  if (!$("#onboardingDialog").open) $("#onboardingDialog").showModal();
}

async function signInWithGoogle() {
  if (!$("#setupAccountConsent").checked) throw new Error("Accept the Terms and Privacy Notice to continue.");
  const button = $("#onboardingNext"); button.disabled = true; button.textContent = "Opening Google…";
  $("#onboardingProgress").hidden = false; $("#onboardingProgress span").textContent = "Waiting for secure Google sign-in…";
  try {
    const attempt = await api("/api/account/google/start", { method: "POST", body: JSON.stringify({ acceptTerms: true }) });
    window.open(attempt.url, "_blank", "noopener");
    const deadline = Math.min(new Date(attempt.expiresAt).getTime(), Date.now() + 10 * 60_000);
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1200));
      const result = await api("/api/account/google/status", {
        method: "POST", body: JSON.stringify({ attemptId: attempt.attemptId, secret: attempt.secret })
      });
      if (result.status === "complete") {
        state.account = { signedIn: true, account: result.account };
        await refresh(); setOnboardingStep(nextOnboardingStep());
        notify(`Signed in as ${result.account?.email || "your Google account"}`);
        return;
      }
      if (result.status === "failed" || result.status === "expired") throw new Error(result.error || "Google sign-in was not completed.");
    }
    throw new Error("Google sign-in expired. Try again.");
  } finally {
    $("#onboardingProgress").hidden = true; button.disabled = false;
  }
}

function renderOnboardingBilling() {
  const billing = state.billing;
  const price = monthlySubscriptionPrice();
  $("#setupMonthlyPrice").textContent = `${price}/month`;
  const active = paidSubscriptionReady();
  if (billingCheckoutUrl && Date.now() >= billingCheckoutExpiresAt) billingCheckoutUrl = "";
  const awaiting = Boolean(billingCheckoutUrl);
  $("#setupBillingStatusTitle").textContent = active ? "Payment verified" : awaiting ? "Waiting for payment verification" : billing?.hasSubscription ? "Existing subscription found" : "Payment required before activation";
  $("#setupBillingStatus").textContent = active
    ? "Your paid subscription is linked to this Google account. Continue to connect your Mac."
    : !billing ? "We could not verify your subscription. Check your connection and refresh the status."
    : !billing.configured ? "Secure billing is temporarily unavailable. Please try again later. Activation stays locked until the server verifies payment."
    : awaiting ? "Complete payment in Stripe, then return here. DialDo checks automatically while this screen is open. A checkout page alone does not activate your account."
    : billing.hasSubscription ? "Manage your existing subscription to resolve payment. You do not need to buy a second subscription for this account."
    : "Checkout charges your first month now. We verify payment with the server before assigning your number.";
  $("#setupReturnToCheckout").hidden = !awaiting || active;
  $("#setupReturnToCheckout").textContent = billing?.hasSubscription ? "Return to billing management" : "Return to secure checkout";
  $("#onboardingNext").textContent = active ? "Continue setup" : awaiting || !billing?.configured ? "Refresh subscription status" : billing.hasSubscription ? "Manage subscription" : `Subscribe for ${price}/month`;
}

async function openSubscriptionCheckout() {
  if (!state.account?.signedIn) throw new Error("Sign in with Google first.");
  const billing = await api("/api/billing");
  state.billing = billing;
  if (!billing.configured) throw new Error("Secure billing is temporarily unavailable. Please try again later.");
  const accountId = state.account.account?.id || state.account.account?.email || "";
  // Reuse the pending session on repeated clicks; the server also enforces account-level idempotency.
  if (!billingCheckoutUrl || Date.now() >= billingCheckoutExpiresAt || billingCheckoutAccountId !== accountId || billing.hasSubscription) {
    const result = await api(billing.hasSubscription ? "/api/billing/portal" : "/api/billing/checkout", { method: "POST", body: "{}" });
    const checkoutUrl = new URL(result.url);
    if (checkoutUrl.protocol !== "https:" || !["checkout.stripe.com", "billing.stripe.com"].includes(checkoutUrl.hostname)) {
      throw new Error("The billing service returned an unexpected checkout address. Please contact support.");
    }
    billingCheckoutUrl = checkoutUrl.href;
    billingCheckoutAccountId = accountId;
    billingCheckoutExpiresAt = result.expiresAt ? Date.parse(result.expiresAt) : Date.now() + 10 * 60_000;
  }
  window.open(billingCheckoutUrl, "_blank", "noopener");
  billingPollingUntil = Date.now() + 10 * 60_000;
  if (onboardingStep === 1) renderOnboardingBilling();
}

async function refreshSubscriptionStatus() {
  if (billingRefreshInFlight) return false;
  billingRefreshInFlight = true;
  try {
    state.billing = await api("/api/billing");
    renderBilling();
    if (!paidSubscriptionReady()) {
      if (onboardingStep === 1) renderOnboardingBilling();
      return false;
    }
    billingPollingUntil = 0;
    billingCheckoutUrl = "";
    await refresh();
    if (!paidSubscriptionReady()) return false;
    if ($("#onboardingDialog").open && onboardingStep === 1) {
      setOnboardingStep(nextOnboardingStep());
      notify("Subscription verified. Continue connecting your Mac.");
    }
    return true;
  } finally { billingRefreshInFlight = false; }
}

async function continueSubscriptionSetup() {
  if (!state.account?.signedIn) throw new Error("Sign in with Google first.");
  if (await refreshSubscriptionStatus()) return;
  if (billingCheckoutUrl) {
    $("#onboardingError").textContent = "Payment is not verified yet. Complete Stripe checkout or resolve your existing subscription, then refresh. Do not purchase a second subscription.";
    return;
  }
  await openSubscriptionCheckout();
}

setInterval(() => {
  if (!$("#onboardingDialog").open || onboardingStep !== 1 || !state.account?.signedIn || Date.now() >= billingPollingUntil || onboardingActionInFlight) return;
  void refreshSubscriptionStatus().catch(() => {
    $("#setupBillingStatus").textContent = "Unable to reach billing right now. Your payment will be checked again; you can also refresh the status.";
  });
}, 3000);

$("#setupReturnToCheckout").addEventListener("click", async () => {
  const button = $("#setupReturnToCheckout");
  if (button.disabled) return;
  button.disabled = true;
  try { await openSubscriptionCheckout(); }
  catch (error) { $("#onboardingError").textContent = error.message; }
  finally { button.disabled = false; }
});

async function activateManagedMac() {
  const caller = normalizeCallerNumber($("#setupAllowedCaller").value);
  const pin = $("#setupVoicePin").value;
  if (!state.account?.signedIn) throw new Error("Sign in with Google first.");
  if (!paidSubscriptionReady()) throw Object.assign(new Error("Activate your paid subscription before claiming a number."), { status: 402 });
  if (!caller) throw new Error("Enter a valid phone number. US numbers can be entered with or without +1.");
  if (!/^\d{4,12}$/.test(pin)) throw new Error("Choose a 4–12 digit numeric PIN.");
  if (!$("#setupActivationConsent").checked) throw new Error("Approve the number assignment and safety notice to continue.");
  const areaCode = callerAreaCode(caller) || "312";

  const button = $("#onboardingNext"); button.disabled = true; button.textContent = "Connecting…";
  $("#onboardingProgress").hidden = false; $("#onboardingError").textContent = "";
  const messages = ["Connecting your DialDo account…", "Claiming the lowest-cost available number…", "Protecting this Mac with your caller and PIN…"];
  const timers = messages.map((message, index) => setTimeout(() => { $("#onboardingProgress span").textContent = message; }, 850 * (index + 1)));
  try {
    if (!state.desktop?.onboardingComplete && !managedSettingsSaved) {
      await api("/api/desktop/settings", { method: "POST", body: JSON.stringify(managedDesktopPayload(true)) });
      managedSettingsSaved = true; needsSetupRestart = true;
    }
    const result = await api("/api/users/quick-onboard", { method: "POST", body: JSON.stringify({
      requestId: onboardingRequestId,
      id: "owner",
      name: state.account?.account?.name || state.desktop?.defaultOwnerName || "Mac Owner",
      workspaceRoot: state.desktop?.defaultWorkspace || "/Users/Shared",
      allowedCallers: [caller],
      pin,
      notifyChannel: "sms",
      notifyTo: caller,
      model: "gpt-5.6-terra",
      areaCode,
      confirmPurchase: true,
      enrollmentCode: ""
    }) });
    setupProvisionedNumber = result.phoneNumber;
    $("#setupVoicePin").value = "";
    await refresh(); setOnboardingStep(3);
  } finally {
    timers.forEach(clearTimeout); $("#onboardingProgress").hidden = true; button.disabled = false;
  }
}

async function finishManagedSetup() {
  if (!needsSetupRestart) { $("#onboardingDialog").close(); return; }
  const button = $("#onboardingNext"); button.disabled = true; button.textContent = "Restarting…";
  await api("/api/desktop/restart", { method: "POST", body: "{}" });
}

$("#onboardingForm").addEventListener("submit", (event) => event.preventDefault());
$("#openOnboarding").addEventListener("click", openOnboarding);
$("#closeOnboarding").addEventListener("click", () => $("#onboardingDialog").close());
$("#onboardingNext").addEventListener("click", async () => {
  if (onboardingActionInFlight) return;
  onboardingActionInFlight = true;
  $("#onboardingNext").disabled = true;
  try {
    if (onboardingStep === 0) await signInWithGoogle();
    else if (onboardingStep === 1) await continueSubscriptionSetup();
    else if (onboardingStep === 2) await activateManagedMac();
    else await finishManagedSetup();
  }
  catch (error) {
    if (error.status === 402) {
      await refresh();
      setOnboardingStep(1);
      $("#onboardingError").textContent = "A paid subscription is required. Review payment here before claiming your number. Your caller and PIN entries are kept in this screen.";
    } else $("#onboardingError").textContent = error.message;
  } finally {
    onboardingActionInFlight = false;
    $("#onboardingNext").disabled = false;
    if (onboardingStep === 1) renderOnboardingBilling();
    else $("#onboardingNext").textContent = onboardingStep === 0 ? "Continue with Google" : onboardingStep === 2 ? "Claim my number" : needsSetupRestart ? "Finish & restart" : "Done";
  }
});
$("#copySetupNumber").addEventListener("click", async () => { const number = $("#setupPersonalNumber").textContent; if (number && number !== "Number pending") { await navigator.clipboard.writeText(number); notify("Personal number copied"); } });
