-- Separate database logins for Recieve (M6).
--
-- recieve_owner owns every table and runs schema changes (`recieve migrate`).
-- recieve_app is what the server runs as: it can read and write its working
-- tables, but on the ledger it can only add and read rows. It can't change or
-- remove ledger rows, switch off the guard that stops that, or drop the guard,
-- because only a table's owner can.
--
-- 1. As a superuser, once. Use long random passwords from your secret store.
create role recieve_owner login password 'CHANGE-ME-owner';
create role recieve_app login password 'CHANGE-ME-app';
grant connect on database recieve to recieve_owner, recieve_app;
grant usage, create on schema public to recieve_owner;
grant usage on schema public to recieve_app;
revoke create on schema public from public;
-- Tables recieve_owner makes from now on are usable by the server, except as limited below.
alter default privileges for role recieve_owner in schema public grant select, insert, update, delete on tables to recieve_app;
alter default privileges for role recieve_owner in schema public grant usage, select on sequences to recieve_app;

-- 2. Run `recieve migrate` with DATABASE_URL set to the recieve_owner login.
--    (An existing database made by another login: `alter table ... owner to recieve_owner` for each recieve_ table first.)

-- 3. As recieve_owner, after every `recieve migrate`: the ledger is add-and-read only for the server.
grant select, insert, update, delete on all tables in schema public to recieve_app;
grant usage, select on all sequences in schema public to recieve_app;
revoke update, delete, truncate on recieve_ledger, recieve_journals from recieve_app;

-- 4. Start the server with DATABASE_URL set to the recieve_app login and RECIEVE_DB_MIGRATE=0.
--    It refuses to start if the ledger's guards are missing or switched off, and in production
--    it warns if its login could change ledger rows.
