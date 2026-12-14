-- Separate database logins for Recievr (M6).
--
-- recievr_owner owns every table and runs schema changes (`recievr migrate`).
-- recievr_app is what the server runs as: it can read and write its working
-- tables, but on the ledger it can only add and read rows. It can't change or
-- remove ledger rows, switch off the guard that stops that, or drop the guard,
-- because only a table's owner can.
--
-- 1. As a superuser, once. Use long random passwords from your secret store.
create role recievr_owner login password 'CHANGE-ME-owner';
create role recievr_app login password 'CHANGE-ME-app';
grant connect on database recievr to recievr_owner, recievr_app;
grant usage, create on schema public to recievr_owner;
grant usage on schema public to recievr_app;
revoke create on schema public from public;
-- Tables recievr_owner makes from now on are usable by the server, except as limited below.
alter default privileges for role recievr_owner in schema public grant select, insert, update, delete on tables to recievr_app;
alter default privileges for role recievr_owner in schema public grant usage, select on sequences to recievr_app;

-- 2. Run `recievr migrate` with DATABASE_URL set to the recievr_owner login.
--    (An existing database made by another login: `alter table ... owner to recievr_owner` for each recievr_ table first.)

-- 3. As recievr_owner, after every `recievr migrate`: the ledger is add-and-read only for the server.
grant select, insert, update, delete on all tables in schema public to recievr_app;
grant usage, select on all sequences in schema public to recievr_app;
revoke update, delete, truncate on recievr_ledger, recievr_journals from recievr_app;

-- 4. Start the server with DATABASE_URL set to the recievr_app login and RECIEVR_DB_MIGRATE=0.
--    It refuses to start if the ledger's guards are missing or switched off, and in production
--    it warns if its login could change ledger rows.
