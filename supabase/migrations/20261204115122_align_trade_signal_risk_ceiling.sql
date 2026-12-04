-- Align persisted signal risk with the validated settings ceiling.
alter table public.trade_signals
  drop constraint if exists trade_signals_risk_pct_check;
alter table public.trade_signals
  add constraint trade_signals_risk_pct_check
  check (risk_pct > 0 and risk_pct <= 5.000);
comment on column public.trade_signals.risk_pct is
  'Candidate risk percentage; validated against bot_settings and capped at 5 percent.';
