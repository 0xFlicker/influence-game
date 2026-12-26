ALTER TABLE authentication_credentials
  ADD COLUMN IF NOT EXISTS login_wallet_address text;
