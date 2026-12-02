import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = "https://rozfwcokrccqdxtxcryr.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_mHqWqzwX6Kcoup9WD91TIw__ZAuFmuk";
const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY);

const $ = (id) => document.getElementById(id);
const authPanel = $("auth-panel");
const dashboard = $("dashboard");
const authMessage = $("auth-message");
const settingsMessage = $("settings-message");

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
  try { await loadSettings(data.user.id); message(authMessage, "Signed in successfully.", "success"); }
  catch (e) { message(authMessage, "Signed in, but settings could not load: " + e.message, "error"); }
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
  try { await loadSettings(data.user.id); message(authMessage, "Account created and demo preferences initialized.", "success"); }
  catch (e) { message(authMessage, "Account created, but settings initialization failed: " + e.message, "error"); }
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

supabase.auth.onAuthStateChange(async (event, session) => {
  showSession(session);
  if (session?.user && event !== "INITIAL_SESSION") {
    try { await loadSettings(session.user.id); }
    catch (e) { message(settingsMessage, "Could not load your saved settings: " + e.message, "error"); }
  }
});

const { data: { session } } = await supabase.auth.getSession();
showSession(session);
if (session?.user) {
  try { await loadSettings(session.user.id); }
  catch (e) { message(settingsMessage, "Could not load your saved settings: " + e.message, "error"); }
}
