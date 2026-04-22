-- Supabase 数据库表结构（在 Supabase SQL Editor 中执行）

-- 1. 用户表
create table if not exists users (
  id uuid primary key default gen_random_uuid(),
  username text unique not null,
  password_hash text not null,
  status text default 'approved',
  role text default 'user',
  created_at timestamptz default now()
);

-- 2. 全景图表
create table if not exists panoramas (
  id text primary key,
  user_id uuid references users(id) on delete cascade,
  url text,
  final_url text,
  status text default 'ready',
  prompt text,
  created_at timestamptz default now()
);

-- 3. 工作流表
create table if not exists workflows (
  id text primary key,
  user_id uuid references users(id) on delete set null,
  status text default 'pending',
  step text default 'init',
  result_url text,
  error text,
  callback_prefix text,
  step1_urls jsonb,
  logs jsonb default '[]'::jsonb,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

-- 索引
create index if not exists idx_panoramas_user on panoramas(user_id);
create index if not exists idx_workflows_user on workflows(user_id);
