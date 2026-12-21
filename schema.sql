-- PetDetect database schema. Run once in Supabase > SQL Editor > New query > Run.
-- NOTE: this replaces the old test table from the first version of the site.
create extension if not exists pgcrypto;

drop table if exists feedback;
drop table if exists detections;
drop table if exists users;

create table users (
  id            uuid primary key default gen_random_uuid(),
  name          text not null,
  email         text not null unique,
  password_hash text not null,
  role          text not null default 'user' check (role in ('user', 'admin')),
  created_at    timestamptz not null default now()
);

create table detections (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references users(id) on delete cascade,
  model          text not null check (model in ('dog', 'cat', 'bird')),
  source         text not null check (source in ('upload', 'camera')),
  image_name     text,
  threshold      numeric not null,          -- 0..1 confidence threshold used for this run
  object_count   integer not null default 0,
  counts         jsonb not null default '{}'::jsonb,   -- {"dog": 2}
  top_confidence numeric,                   -- 0..1, highest box score
  inference_ms   numeric,                   -- browser preprocessing + ONNX forward pass
  boxes          jsonb not null default '[]'::jsonb,   -- [{label, score, left, top, right, bottom}]
  thumbnail      text,                      -- small annotated JPEG data URL
  created_at     timestamptz not null default now()
);
create index detections_user_created on detections (user_id, created_at desc);
create index detections_model on detections (model);

create table feedback (
  id           uuid primary key default gen_random_uuid(),
  detection_id uuid not null references detections(id) on delete cascade,
  user_id      uuid not null references users(id) on delete cascade,
  type         text not null check (type in ('incorrect_label', 'false_detection', 'missed_object')),
  comment      text,
  created_at   timestamptz not null default now()
);
create index feedback_detection on feedback (detection_id);

-- Row Level Security: the browser never talks to Supabase directly. Only the Vercel function,
-- using the service role key, can read or write these tables. With RLS on and no policies,
-- the public anon key can do nothing.
alter table users      enable row level security;
alter table detections enable row level security;
alter table feedback   enable row level security;
