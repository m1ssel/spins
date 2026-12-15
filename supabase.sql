-- Spins backend. Lives in the Supabase project of Woody (the free plan allows only two projects),
-- in its own spins_* tables. Run in Supabase: SQL Editor → New query → paste → Run. Safe to run again.
--
-- Access: the same accounts as Woody; only accounts approved in Woody (woody_is_approved()) can use Spins.
-- Everyone sees only their own rows (row level security).
-- Background polling of Spotify runs as a Netlify scheduled function (netlify/functions/spins-cron.mjs)
-- with the service role key, which bypasses RLS.

/* ---------- listening history ---------- */
create sequence if not exists public.spins_seq;

create table if not exists public.spins_plays (
  user_id uuid not null references auth.users on delete cascade,
  id      text not null,             -- "<ts>|<track uri or name>"
  ts      bigint not null,           -- end of play, ms since epoch
  ms      integer not null,          -- ms played
  t       text not null,             -- track
  a       text not null,             -- artist as uploaded
  al      text not null default '',  -- album
  u       text not null default '',  -- spotify:track:… (empty in the basic export)
  s       text not null,             -- source: x = extended archive, b = basic archive, api = recently-played
  sk      smallint not null default 0,
  seq     bigint not null default nextval('public.spins_seq'),
  primary key (user_id, id)
);
create index if not exists spins_plays_seq on public.spins_plays (user_id, seq);

/* ---------- artist remap rules ---------- */
create table if not exists public.spins_rules (
  user_id    uuid not null references auth.users on delete cascade,
  id         text not null,
  data       jsonb,
  deleted    boolean not null default false,
  updated_at timestamptz not null default now(),
  seq        bigint not null default nextval('public.spins_seq'),
  primary key (user_id, id)
);
create index if not exists spins_rules_seq on public.spins_rules (user_id, seq);

-- Every change gets a new seq, so devices can pull "everything after the seq I saw".
create or replace function public.spins_bump_seq() returns trigger language plpgsql as $$
begin
  new.seq := nextval('public.spins_seq');
  new.updated_at := now();
  return new;
end $$;
drop trigger if exists spins_rules_bump on public.spins_rules;
create trigger spins_rules_bump before update on public.spins_rules for each row execute function public.spins_bump_seq();

/* ---------- per-user state ---------- */
create table if not exists public.spins_state (
  user_id      uuid primary key references auth.users on delete cascade,
  archive_max  bigint not null default 0,      -- last play covered by an imported archive
  has_extended boolean not null default false, -- extended history imported (basic history is then ignored)
  epoch        integer not null default 0      -- bumped when history is wiped; devices then drop their cache
);

/* ---------- Spotify link (written by the app, used by the background poller) ---------- */
create table if not exists public.spins_spotify (
  user_id        uuid primary key references auth.users on delete cascade,
  client_id      text not null,
  refresh_token  text not null,
  access_token   text,
  expires_at     timestamptz,
  display_name   text,
  last_played_at bigint not null default 0,  -- newest play already collected
  last_poll_at   timestamptz,
  error          text                        -- 'reconnect' when Spotify revoked access
);
-- Spotify rate-limited track lookups until then (the poller leaves them alone meanwhile).
alter table public.spins_spotify add column if not exists limited_until timestamptz;

/* ---------- credited artists of a track (public Spotify data, shared by all users) ---------- */
-- The archive names only one artist per play; feats come from here. Filled by the background poller
-- (and by the app when it looks up covers). artists = [] marks a track Spotify no longer has.
create table if not exists public.spins_tracks (
  uri     text primary key,
  artists jsonb not null,  -- ["Artist", "Feat artist", ...]
  seq     bigint not null default nextval('public.spins_seq')
);
create index if not exists spins_tracks_seq on public.spins_tracks (seq);

-- Track URIs in a user's history that have no artists yet (for the poller).
create or replace function public.spins_missing_tracks(p_user uuid, p_limit integer) returns setof text
language sql stable security definer set search_path = public as $$
  select distinct p.u from public.spins_plays p
  where p.user_id = p_user and p.u like 'spotify:track:%'
    and not exists (select 1 from public.spins_tracks t where t.uri = p.u)
  limit p_limit
$$;
revoke execute on function public.spins_missing_tracks(uuid, integer) from public, anon, authenticated;

/* ---------- row level security ---------- */
alter table public.spins_plays   enable row level security;
alter table public.spins_rules   enable row level security;
alter table public.spins_state   enable row level security;
alter table public.spins_spotify enable row level security;
alter table public.spins_tracks  enable row level security;

drop policy if exists "spins own plays" on public.spins_plays;
create policy "spins own plays" on public.spins_plays for all to authenticated
  using (user_id = auth.uid() and public.woody_is_approved())
  with check (user_id = auth.uid() and public.woody_is_approved());

drop policy if exists "spins own rules" on public.spins_rules;
create policy "spins own rules" on public.spins_rules for all to authenticated
  using (user_id = auth.uid() and public.woody_is_approved())
  with check (user_id = auth.uid() and public.woody_is_approved());

drop policy if exists "spins own state" on public.spins_state;
create policy "spins own state" on public.spins_state for select to authenticated
  using (user_id = auth.uid() and public.woody_is_approved());

drop policy if exists "spins own spotify" on public.spins_spotify;
create policy "spins own spotify" on public.spins_spotify for all to authenticated
  using (user_id = auth.uid() and public.woody_is_approved())
  with check (user_id = auth.uid() and public.woody_is_approved());

drop policy if exists "spins read tracks" on public.spins_tracks;
create policy "spins read tracks" on public.spins_tracks for select to authenticated using (public.woody_is_approved());
drop policy if exists "spins add tracks" on public.spins_tracks;
create policy "spins add tracks" on public.spins_tracks for insert to authenticated with check (public.woody_is_approved());

grant select, insert, update, delete on public.spins_plays, public.spins_rules, public.spins_spotify to authenticated;
grant select, insert on public.spins_tracks to authenticated;
grant select on public.spins_state to authenticated;
grant usage on sequence public.spins_seq to authenticated;
-- The background poller (Netlify functions) uses the service role; newer projects don't grant it by default.
grant select, insert, update, delete on public.spins_plays, public.spins_rules, public.spins_state, public.spins_spotify, public.spins_tracks to service_role;
grant execute on function public.spins_missing_tracks(uuid, integer) to service_role;
grant usage on sequence public.spins_seq to service_role;

/* ---------- RPCs ---------- */
-- After an archive import: remember how far the archive goes.
create or replace function public.spins_set_archive(p_max bigint, p_extended boolean) returns public.spins_state
language plpgsql security definer set search_path = public as $$
declare r public.spins_state;
begin
  if not public.woody_is_approved() then raise exception 'not approved'; end if;
  insert into public.spins_state (user_id, archive_max, has_extended) values (auth.uid(), p_max, p_extended)
  on conflict (user_id) do update set archive_max = greatest(spins_state.archive_max, excluded.archive_max),
                                      has_extended = spins_state.has_extended or excluded.has_extended
  returning * into r;
  return r;
end $$;

-- Delete the whole history (rules stay). Other devices notice the new epoch and drop their cache.
create or replace function public.spins_wipe() returns public.spins_state
language plpgsql security definer set search_path = public as $$
declare r public.spins_state;
begin
  if not public.woody_is_approved() then raise exception 'not approved'; end if;
  delete from public.spins_plays where user_id = auth.uid();
  insert into public.spins_state (user_id, epoch) values (auth.uid(), 1)
  on conflict (user_id) do update set archive_max = 0, has_extended = false, epoch = spins_state.epoch + 1
  returning * into r;
  update public.spins_spotify set last_played_at = 0 where user_id = auth.uid();
  return r;
end $$;

grant execute on function public.spins_set_archive(bigint, boolean) to authenticated;
grant execute on function public.spins_wipe() to authenticated;
