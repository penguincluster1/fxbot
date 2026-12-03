import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = "https://rozfwcokrccqdxtxcryr.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_mHqWqzwX6Kcoup9WD91TIw__ZAuFmuk";
const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY);

const $ = (id) => document.getElementById(id);
const authPanel = $("auth-panel");
const dashboard = $("dashboard");
const authMessage = $("auth-message");
const settingsMessage = $("settings-message");
let telemetryTimer = null;

function message(node, text, kind = "") {
  node.textContent = text;
  node.className = "form-message" + (kind ? " " + kind : "");
}

function showSession(session) {
  const signedIn = Boolean(session?.user);
  authPanel.hidden = signedIn;
  dashboard.hidden = !signedIn;
  $("header-status").textContent = signedIn ? "Signed in" : "Not signed in";
  if (signedIn) $("user-email").textContent = session.user.email || "Account";
  if (!signedIn && telemetryTimer) {
    clearInterval(telemetryTimer);
    telemetryTimer = null;
  }
}

async function loadSettings(userId) {
  const { data, error } = await supabase.from("bot_settings")
    .select("mode,risk_per_trade_pct,daily_loss_limit_pct,max_open_positions,starting_balance_ngn,live_trading_enabled")
    .eq("user_id", userId).maybeSingle();
  if (error) throw error;
  if (!data) {
    const { error: insertError } = await supabase.from("bot_settings").insert({ user_id: userId });
    if (insertError && insertError.code !== "23505") throw insertError;
    return loadSettings(userId);
  }
  $("mode").value = data.mode;
  $("risk").value = Number(data.risk_per_trade_pct);
  $("daily-loss").value = Number(data.daily_loss_limit_pct);
  $("max-positions").value = data.max_open_positions;
}

async function loadBrokerTelemetry(userId) {
  const { data, error } = await supabase.from("broker_connections")
    .select("account_login,broker_server,broker_company,account_currency,account_balance,account_equity,open_positions,connection_status,terminal_connected,last_heartbeat_at")
    .eq("user_id", userId).eq("broker", "FBS").eq("platform", "MT5")
    .order("updated_at", { ascending: false }).limit(1).maybeSingle();

  if (error) {
    $("broker-status").textContent = "Telemetry unavailable";
    $("broker-status").className = "tag";
    $("broker-balance").textContent = "—";
    $("broker-equity").textContent = "—";
    $("broker-positions").textContent = "—";
    $("broker-server").textContent = "FBS-Demo";
    $("broker-handshake").textContent = "Database read failed";
    return;
  }

  if (!data) {
    $("broker-status").textContent = "Awaiting first heartbeat";
    $("broker-status").className = "tag";
    $("broker-balance").textContent = "—";
    $("broker-equity").textContent = "—";
    $("broker-positions").textContent = "—";
    $("broker-server").textContent = "FBS-Demo";
    $("broker-handshake").textContent = "No telemetry received";
    return;
  }

  const lastSeen = data.last_heartbeat_at ? new Date(data.last_heartbeat_at) : null;
  const fresh = lastSeen && (Date.now() - lastSeen.getTime()) <= 45000;
  const connected = data.connection_status === "connected" && data.terminal_connected && fresh;
  const currency = data.account_currency || "";
  const money = (value) => value == null ? "—" :
    new Intl.NumberFormat(undefined, { style: "currency", currency: currency || "USD", maximumFractionDigits: 2 }).format(Number(value));

  $("broker-status").textContent = connected ? "Connected · Demo" : "Heartbeat stale / disconnected";
  $("broker-status").className = connected ? "tag green" : "tag";
  $("broker-balance").textContent = money(data.account_balance);
  $("broker-equity").textContent = money(data.account_equity);
  $("broker-positions").textContent = String(data.open_positions ?? "—");
  $("broker-server").textContent = data.broker_server || "FBS-Demo";
  $("broker-handshake").textContent = connected ? "MT5 online" : "MT5 offline or stale";
  $("broker-account").textContent = data.account_login ? "••••" + String(data.account_login).slice(-4) : "—";
  $("broker-last-seen").textContent = lastSeen ? lastSeen.toLocaleString() : "Not received";
}

function startTelemetryPolling(userId) {
  if (telemetryTimer) clearInterval(telemetryTimer);
  loadBrokerTelemetry(userId).catch((e) => console.error("Broker telemetry load failed", e));
  telemetryTimer = setInterval(() => {
    loadBrokerTelemetry(userId).catch((e) => console.error("Broker telemetry refresh failed", e));
  }, 15000);
}

$("auth-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const email = $("email").value.trim();
  const password = $("password").value;
  $("signin-button").disabled = true;
  $("signup-button").disabled = true;
  message(authMessage, "Signing in…");
  const { data, error } = await supabase.auth.signInWithPassword({ email, password });
  $("signin-button").disabled = false;
  $("signup-button").disabled = false;
  if (error) return message(authMessage, error.message, "error");
  showSession(data.session);
  try {
    await loadSettings(data.user.id);
    startTelemetryPolling(data.user.id);
    message(authMessage, "Signed in successfully.", "success");
  } catch (e) { message(authMessage, "Signed in, but settings could not load: " + e.message, "error"); }
});

$("signup-button").addEventListener("click", async () => {
  const email = $("email").value.trim();
  const password = $("password").value;
  if (!email || password.length < 8) return message(authMessage, "Enter a valid email and a password of at least 8 characters.", "error");
  $("signup-button").disabled = true;
  message(authMessage, "Creating your account…");
  const { data, error } = await supabase.auth.signUp({ email, password });
  $("signup-button").disabled = false;
  if (error) return message(authMessage, error.message, "error");
  if (!data.session) {
    return message(authMessage, "Account created. Check your email to confirm the address, then sign in here.", "success");
  }
  showSession(data.session);
  try {
    await loadSettings(data.user.id);
    startTelemetryPolling(data.user.id);
    message(authMessage, "Account created and demo preferences initialized.", "success");
  } catch (e) { message(authMessage, "Account created, but settings initialization failed: " + e.message, "error"); }
});

$("settings-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return message(settingsMessage, "Please sign in again.", "error");
  const mode = $("mode").value;
  const risk = Number($("risk").value);
  const dailyLoss = Number($("daily-loss").value);
  const maxPositions = Number($("max-positions").value);
  if (!(risk > 0 && risk <= 1) || !(dailyLoss > 0 && dailyLoss <= 5) || !(maxPositions >= 1 && maxPositions <= 5 && Number.isInteger(maxPositions))) {
    return message(settingsMessage, "Check the allowed risk, daily loss and position limits.", "error");
  }
  $("save-settings").disabled = true;
  message(settingsMessage, "Saving…");
  const { error } = await supabase.from("bot_settings").upsert({
    user_id: user.id, mode, risk_per_trade_pct: risk,
    daily_loss_limit_pct: dailyLoss, max_open_positions: maxPositions,
    auto_trading_enabled: mode === "automatic", live_trading_enabled: false,
    environment: "demo", starting_balance_ngn: 10000, updated_at: new Date().toISOString()
  });
  $("save-settings").disabled = false;
  if (error) return message(settingsMessage, error.message, "error");
  message(settingsMessage, "Configuration saved. These settings do not activate trade execution.", "success");
});

$("signout-button").addEventListener("click", async () => {
  const { error } = await supabase.auth.signOut();
  if (error) return message(settingsMessage, error.message, "error");
  showSession(null);
});

supabase.auth.onAuthStateChange((_event, session) => {
  showSession(session);
  if (session?.user) startTelemetryPolling(session.user.id);
});

const { data: { session } } = await supabase.auth.getSession();
showSession(session);
if (session?.user) {
  try {
    await loadSettings(session.user.id);
    startTelemetryPolling(session.user.id);
  } catch (e) { message(settingsMessage, "Could not load your saved settings: " + e.message, "error"); }
}
