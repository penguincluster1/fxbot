-- Make the configured demo allocation currency-neutral.
-- The legacy starting_balance_ngn column is retained for backward compatibility only.
alter table public.bot_settings
  add column if not exists starting_balance_amount numeric(18,2) not null default 10
    check (starting_balance_amount > 0),
  add column if not exists starting_balance_currency text not null default 'USD'
    check (starting_balance_currency ~ '^[A-Z]{3}$');

update public.bot_settings
set starting_balance_amount = 10,
    starting_balance_currency = 'USD',
    updated_at = now()
where starting_balance_amount = 10
  and starting_balance_currency = 'USD';

comment on column public.bot_settings.starting_balance_ngn is
  'Deprecated legacy field; use starting_balance_amount and starting_balance_currency.';
comment on column public.bot_settings.starting_balance_amount is
  'Configured demo allocation cap, not broker-reported account balance.';
comment on column public.bot_settings.starting_balance_currency is
  'ISO 4217 currency for the configured demo allocation cap.';
