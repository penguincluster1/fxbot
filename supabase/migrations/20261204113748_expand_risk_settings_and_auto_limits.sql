-- Expand risk controls and support per-field automatic limits.
alter table public.bot_settings
  drop constraint if exists bot_settings_risk_per_trade_pct_check,
  drop constraint if exists bot_settings_daily_loss_limit_pct_check;

alter table public.bot_settings
  add constraint bot_settings_risk_per_trade_pct_check
    check (risk_per_trade_pct > 0 and risk_per_trade_pct <= 5.000),
  add constraint bot_settings_daily_loss_limit_pct_check
    check (daily_loss_limit_pct > 0 and daily_loss_limit_pct <= 20.000);

alter table public.bot_settings
  add column if not exists daily_loss_auto boolean not null default true,
  add column if not exists max_open_positions_auto boolean not null default true;

comment on column public.bot_settings.daily_loss_auto is
  'When true, daily_loss_limit_pct is recalculated from risk_per_trade_pct.';
comment on column public.bot_settings.max_open_positions_auto is
  'When true, max_open_positions is recalculated from daily_loss_limit_pct and risk_per_trade_pct.';
