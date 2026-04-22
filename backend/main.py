from dotenv import load_dotenv
load_dotenv()

import uvicorn
from fastapi import FastAPI, HTTPException, Request, BackgroundTasks, Depends, Response, UploadFile, File, Form
from fastapi.middleware.cors import CORSMiddleware
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials
from pydantic import BaseModel
from typing import List, Optional, Dict, Any
from PIL import Image
import io
import httpx
import time
import asyncio
import json
import base64
import os
import bcrypt
import jwt
import re

app = FastAPI(title="IMA Pano Engine")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# --- 配置 ---
AIGC_BASE = "http://10.61.195.204:9908"
AIGC_CREATE_URL = f"{AIGC_BASE}/api/v1/aigc/task/create"
AIGC_QUERY_URL = f"{AIGC_BASE}/api/v1/aigc/task/query"
AIGC_PUBLIC_CREATE_URL = "https://artface.linkv.live/api/v1/aigc/task/create"
TENANT_ID = "test"
USER_ID = "evan"
APP_ID = "123"
APP_KIND = "imagent"
APP_NAME = "ima_panorama_test"
PANO_MODEL_VERSION_ID = "midjourney"
PANO_FILL_MODEL_VERSION_ID = "wan2.6-image"
PANO_PROMPT_SUFFIX = "360 seamless panoramic view, equirectangular projection, eye-level camera (1.6m height), tripod mounted 360 camera, nodal point rotation, level horizon, natural perspective, photorealistic, empty scene, 8k --ar 2:1 --v 7 --q 2 --style raw"
PANO_FILL_PROMPT = "将图中的中间空白区域进行补充 只补充中间部分。其他部分禁止做任何修改，只允许填充空白部分 保持原有画风与透视 和构图方式 线条走向 同时保持所有元素自然过渡衔接，如建筑物，人物，道具，地面纹理，天空纹理，天花板/墙壁纹理，室内陈设等等都与非空白部分自然衔接"

JWT_SECRET = os.environ.get("JWT_SECRET", "ima-pano-dev-secret-change-me")
JWT_ALGO = "HS256"

# --- Supabase ---
_supabase_client = None

def get_sb():
    global _supabase_client
    if _supabase_client is None:
        url = os.environ.get("SUPABASE_URL", "")
        key = os.environ.get("SUPABASE_SERVICE_KEY", "")
        if url and key:
            from supabase import create_client
            _supabase_client = create_client(url, key)
        else:
            print("[WARN] SUPABASE_URL / SUPABASE_SERVICE_KEY not set, running in memory-only mode")
    return _supabase_client

def sb_available():
    return get_sb() is not None

# --- Auth helpers ---
security = HTTPBearer(auto_error=False)

def hash_pw(pw: str) -> str:
    return bcrypt.hashpw(pw.encode(), bcrypt.gensalt()).decode()

def check_pw(pw: str, hashed: str) -> bool:
    return bcrypt.checkpw(pw.encode(), hashed.encode())

def make_token(user_id: str, username: str, role: str = "user") -> str:
    return jwt.encode({"sub": user_id, "name": username, "role": role, "iat": int(time.time())}, JWT_SECRET, algorithm=JWT_ALGO)

def decode_token(token: str) -> dict:
    try:
        return jwt.decode(token, JWT_SECRET, algorithms=[JWT_ALGO])
    except jwt.InvalidTokenError:
        return None

async def get_current_user(creds: HTTPAuthorizationCredentials = Depends(security)) -> Optional[dict]:
    if not creds:
        return None
    payload = decode_token(creds.credentials)
    return payload

async def require_user(creds: HTTPAuthorizationCredentials = Depends(security)) -> dict:
    if not creds:
        raise HTTPException(401, "未登录")
    payload = decode_token(creds.credentials)
    if not payload:
        raise HTTPException(401, "token无效或已过期")
    return payload

# --- Invite Code System ---
import random, string

INVITE_PASSWORD = os.environ.get("INVITE_PASSWORD", "192752")
invite_codes: Dict[str, float] = {}  # code -> expire_timestamp

def generate_invite_code() -> str:
    code = ''.join(random.choices(string.ascii_uppercase + string.digits, k=6))
    invite_codes[code] = time.time() + 300  # 5 min
    # cleanup expired
    now = time.time()
    expired = [k for k, v in invite_codes.items() if v < now]
    for k in expired:
        del invite_codes[k]
    return code

def verify_invite_code(code: str) -> bool:
    if not code:
        return False
    now = time.time()
    expire = invite_codes.get(code.upper())
    if expire and expire > now:
        del invite_codes[code.upper()]
        return True
    return False

# --- Auth API ---
class AuthRequest(BaseModel):
    username: str
    password: str
    invite_code: Optional[str] = None

@app.post("/api/auth/register")
async def register(req: AuthRequest):
    sb = get_sb()
    if not sb:
        raise HTTPException(503, "数据库未连接")
    username = req.username.strip()
    if len(username) < 2 or len(req.password) < 4:
        raise HTTPException(400, "用户名至少2位，密码至少4位")
    if not verify_invite_code(req.invite_code or ""):
        raise HTTPException(403, "邀请码无效或已过期")
    existing = sb.table("users").select("id").eq("username", username).execute()
    if existing.data:
        raise HTTPException(409, "用户名已存在")
    pw_hash = hash_pw(req.password)
    result = sb.table("users").insert({"username": username, "password_hash": pw_hash, "status": "approved"}).execute()
    user = result.data[0]
    token = make_token(user["id"], username)
    return {"ok": True, "token": token, "user": {"id": user["id"], "username": username}}

@app.post("/api/auth/login")
async def login(req: AuthRequest):
    sb = get_sb()
    if not sb:
        raise HTTPException(503, "数据库未连接")
    result = sb.table("users").select("id, username, password_hash, status, role").eq("username", req.username.strip()).execute()
    if not result.data:
        raise HTTPException(401, "用户名或密码错误")
    user = result.data[0]
    if not check_pw(req.password, user["password_hash"]):
        raise HTTPException(401, "用户名或密码错误")
    if user.get("status") == "rejected":
        raise HTTPException(403, "该账号已被禁用")
    user_role = user.get("role", "user")
    token = make_token(user["id"], user["username"], user_role)
    return {"ok": True, "token": token, "user": {"id": user["id"], "username": user["username"], "role": user_role}}

@app.get("/api/auth/me")
async def auth_me(user=Depends(require_user)):
    return {"id": user["sub"], "username": user["name"]}

# --- Admin: Invite Code ---
class InviteRequest(BaseModel):
    password: str

@app.post("/api/admin/generate-invite")
async def gen_invite(req: InviteRequest):
    if req.password != INVITE_PASSWORD:
        raise HTTPException(403, "密码错误")
    code = generate_invite_code()
    return {"ok": True, "code": code, "expires_in": 300}

# --- Panoramas CRUD ---
@app.get("/api/panoramas")
async def list_panoramas(user=Depends(require_user)):
    sb = get_sb()
    if not sb:
        return {"items": []}
    result = sb.table("panoramas").select("*").eq("user_id", user["sub"]).order("created_at", desc=True).limit(100).execute()
    return {"items": result.data}

class PanoCreateRequest(BaseModel):
    id: str
    url: str
    status: str = "ready"
    final_url: Optional[str] = None
    prompt: Optional[str] = None

@app.post("/api/panoramas")
async def create_panorama(req: PanoCreateRequest, user=Depends(require_user)):
    sb = get_sb()
    if not sb:
        return {"ok": True}
    sb.table("panoramas").upsert({
        "id": req.id, "user_id": user["sub"],
        "url": req.url, "final_url": req.final_url,
        "status": req.status, "prompt": req.prompt,
    }).execute()
    return {"ok": True}

@app.patch("/api/panoramas/{pano_id}")
async def update_panorama(pano_id: str, request: Request, user=Depends(require_user)):
    sb = get_sb()
    if not sb:
        return {"ok": True}
    body = await request.json()
    allowed = {"url", "final_url", "status", "prompt"}
    updates = {k: v for k, v in body.items() if k in allowed}
    if updates:
        sb.table("panoramas").update(updates).eq("id", pano_id).eq("user_id", user["sub"]).execute()
    return {"ok": True}

@app.delete("/api/panoramas/{pano_id}")
async def delete_panorama(pano_id: str, user=Depends(require_user)):
    sb = get_sb()
    if not sb:
        return {"ok": True}
    sb.table("panoramas").delete().eq("id", pano_id).eq("user_id", user["sub"]).execute()
    return {"ok": True}

# --- Workflow State (hybrid: memory + DB) ---
class WorkflowState:
    """Workflow 状态管理：内存缓存 + Supabase 持久化"""
    def __init__(self):
        self.workflows: Dict[str, dict] = {}

    def create_flow(self, user_id: str = None):
        flow_id = f"flow_{int(time.time())}_{os.urandom(2).hex()}"
        flow = {
            "id": flow_id, "status": "pending", "step": "init",
            "logs": [], "created_at": time.time(), "user_id": user_id,
        }
        self.workflows[flow_id] = flow
        sb = get_sb()
        if sb:
            try:
                sb.table("workflows").insert({
                    "id": flow_id, "user_id": user_id,
                    "status": "pending", "step": "init", "logs": [],
                }).execute()
            except Exception as e:
                print(f"[DB] create_flow error: {e}")
        return flow_id

    def log(self, flow_id, msg):
        entry = {"ts": time.time(), "msg": msg}
        print(f"[{flow_id}] {msg}")
        if flow_id in self.workflows:
            self.workflows[flow_id].setdefault("logs", []).append(entry)
        self._sync_to_db(flow_id)

    def update(self, flow_id, **kwargs):
        if flow_id in self.workflows:
            self.workflows[flow_id].update(kwargs)
        self._sync_to_db(flow_id, kwargs)

    def get(self, flow_id):
        return self.workflows.get(flow_id)

    def _sync_to_db(self, flow_id, extra=None):
        sb = get_sb()
        if not sb:
            return
        try:
            flow = self.workflows.get(flow_id, {})
            db_cols = {"status", "step", "result_url", "error", "callback_prefix", "step1_urls", "logs"}
            updates = {"updated_at": "now()"}
            source = extra if extra else flow
            for k in db_cols:
                if k in source:
                    updates[k] = source[k]
            if "logs" not in updates and "logs" in flow:
                updates["logs"] = flow["logs"]
            sb.table("workflows").update(updates).eq("id", flow_id).execute()
        except Exception as e:
            print(f"[DB] sync error for {flow_id}: {e}")

state = WorkflowState()
temp_images: Dict[str, dict] = {}  # img_id -> {"content": bytes, "media_type": str, "expire_at": float}

def _cleanup_temp_images():
    now = time.time()
    expired = [k for k, v in temp_images.items() if v.get("expire_at", 0) < now]
    for k in expired:
        temp_images.pop(k, None)

def store_temp_image_data_url(data_url: str, ttl_seconds: int = 1800) -> str:
    m = re.match(r"^data:(image/[a-zA-Z0-9.+-]+);base64,(.+)$", data_url or "")
    if not m:
        raise HTTPException(400, "仅支持 data:image/*;base64 格式")
    media_type = m.group(1)
    b64_data = m.group(2)
    try:
        content = base64.b64decode(b64_data)
    except Exception:
        raise HTTPException(400, "base64 图片数据无效")
    img_id = f"tmp_{int(time.time())}_{os.urandom(4).hex()}"
    _cleanup_temp_images()
    temp_images[img_id] = {
        "content": content,
        "media_type": media_type,
        "expire_at": time.time() + ttl_seconds,
    }
    return img_id

def is_flow_cancelled(flow_id: str) -> bool:
    flow = state.get(flow_id)
    return bool(flow and flow.get("status") == "cancelled")


def build_step1_prompt(base_prompt: str, has_ref_image: bool) -> str:
    p = (base_prompt or "").strip()
    prefix = ""
    if has_ref_image:
        prefix = "Based on the reference image scene, generate a 360-degree panoramic view that preserves the environment layout, perspective, and visual style"
    head = ", ".join(filter(None, [prefix, p]))
    if not head:
        return PANO_PROMPT_SUFFIX
    if PANO_PROMPT_SUFFIX in head:
        return head
    return head + ", " + PANO_PROMPT_SUFFIX


# --- 图像处理 ---
def download_image(url):
    try:
        if url.startswith("data:image"):
            header, encoded = url.split(",", 1)
            return Image.open(io.BytesIO(base64.b64decode(encoded)))
        else:
            resp = httpx.get(url, timeout=60.0)
            resp.raise_for_status()
            return Image.open(io.BytesIO(resp.content))
    except Exception as e:
        print(f"Download Error: {e}")
        return None

def image_to_base64(img, format="PNG"):
    buf = io.BytesIO()
    img.save(buf, format=format)
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()

def normalize_to_2to1(img):
    w, h = img.size
    if not w or not h:
        return img
    ratio = w / h
    if ratio >= 2:
        target_h = h
        target_w = max(2, target_h * 2)
    else:
        target_w = w
        target_h = max(1, target_w // 2)
    if target_w % 2 != 0:
        target_w -= 1
    sx = max(0, (w - target_w) // 2)
    sy = max(0, (h - target_h) // 2)
    return img.crop((sx, sy, sx + target_w, sy + target_h))

def normalize_to_square(img):
    w, h = img.size
    side = min(w, h)
    sx = (w - side) // 2
    sy = (h - side) // 2
    return img.crop((sx, sy, sx + side, sy + side))

def process_step1_hole(img_url):
    img = download_image(img_url)
    if not img:
        return None
    pano = normalize_to_2to1(img)
    w, h = pano.size
    half = w // 2
    swapped = Image.new('RGB', (w, h))
    swapped.paste(pano.crop((half, 0, w, h)), (0, 0))
    swapped.paste(pano.crop((0, 0, half, h)), (half, 0))
    side = h
    sx = (w - side) // 2
    square = swapped.crop((sx, 0, sx + side, side))
    hole = square.convert("RGBA")
    clear_w = side // 3
    clear_x = (side - clear_w) // 2
    transparent = Image.new("RGBA", (clear_w, side), (0, 0, 0, 0))
    hole.paste(transparent, (clear_x, 0))
    return image_to_base64(swapped), image_to_base64(hole)

def process_step2_compose(swapped_b64, fill_url):
    swapped = download_image(swapped_b64)
    fill_raw = download_image(fill_url)
    if not swapped or not fill_raw:
        return None
    w, h = swapped.size
    side = h
    fill = normalize_to_square(fill_raw).resize((side, side), Image.LANCZOS)
    sx = (w - side) // 2
    swapped.paste(fill, (sx, 0))
    return image_to_base64(swapped)

# --- 异步任务编排 ---
async def call_aigc(payload, url=None):
    async with httpx.AsyncClient() as client:
        r = await client.post(url or AIGC_CREATE_URL, json=payload, timeout=30)
        return r.json()

async def query_aigc_task(id_task: str) -> dict:
    try:
        async with httpx.AsyncClient() as client:
            r = await client.post(AIGC_QUERY_URL, json={"id_task": id_task}, timeout=10)
            return r.json()
    except Exception as e:
        print(f"[AIGC query error] {e}")
        return {"data": {"task_status": "pending"}}

async def poll_aigc_task(id_task: str, flow_id: str, max_wait: int = 300, interval: int = 5) -> Optional[List[str]]:
    """轮询 AIGC 任务状态，返回图片 URL 列表或 None"""
    elapsed = 0
    while elapsed < max_wait:
        if is_flow_cancelled(flow_id):
            state.log(flow_id, "任务已取消，停止轮询")
            return None
        await asyncio.sleep(interval)
        elapsed += interval
        try:
            res = await query_aigc_task(id_task)
            data = res.get("data", {})
            status = data.get("task_status", "")
            if status in ("pending", "processing", "running"):
                if elapsed % 30 == 0:
                    state.log(flow_id, f"AIGC 任务处理中... ({elapsed}s)")
                continue
            if status in ("success", "completed", "done"):
                urls = extract_image_urls(data)
                if urls:
                    return urls
                raw = json.dumps(data, ensure_ascii=False)[:500]
                state.log(flow_id, f"任务完成但未找到图片URL: {raw}")
                return None
            if status in ("failed", "error", "cancelled"):
                state.log(flow_id, f"AIGC 任务失败: {status}")
                return None
        except Exception as e:
            state.log(flow_id, f"查询任务状态异常: {e}")
    state.log(flow_id, f"AIGC 任务超时 ({max_wait}s)")
    return None

def _extract_task_id(res: dict) -> str:
    for path in [
        lambda r: r.get("data", {}).get("task_id"),
        lambda r: r.get("data", {}).get("id_task"),
        lambda r: r.get("task_id"),
        lambda r: r.get("id_task"),
        lambda r: r.get("data", {}).get("id"),
        lambda r: r.get("id"),
        lambda r: r.get("data", {}).get("taskId"),
        lambda r: r.get("taskId"),
    ]:
        try:
            v = path(res)
            if v is not None:
                return str(v)
        except Exception:
            pass
    print(f"[WARN] 无法提取 task_id，AIGC 原始响应: {json.dumps(res, ensure_ascii=False)[:500]}")
    return "unknown"

# --- Generate API ---
class GenRequest(BaseModel):
    prompt: str
    ref_image: Optional[str] = None
    callback_prefix: str

@app.post("/api/generate")
async def start_generation(req: GenRequest, user: Optional[dict] = Depends(get_current_user)):
    user_id = user["sub"] if user else None
    flow_id = state.create_flow(user_id=user_id)
    state.log(flow_id, "任务初始化...")

    has_ref = bool(req.ref_image)
    full_prompt = build_step1_prompt(req.prompt, has_ref)
    category = "image_to_image" if has_ref else "text_to_image"
    input_images = [req.ref_image] if has_ref else []

    state.log(flow_id, f"Prompt: {full_prompt}")
    state.log(flow_id, f"Category: {category}, Model: {PANO_MODEL_VERSION_ID}")

    payload = {
        "tenant_id": TENANT_ID, "user_id": USER_ID, "app_id": APP_ID,
        "app_kind": APP_KIND, "app_name": APP_NAME,
        "aigc_category": category,
        "model_version_id": PANO_MODEL_VERSION_ID,
        "input_images": input_images,
        "parameters": {"prompt": full_prompt},
        "callback_url": f"{req.callback_prefix}/api/webhook/step1?flow_id={flow_id}"
    }

    state.log(flow_id, "提交 Step1 到 AIGC 服务...")
    try:
        res = await call_aigc(payload)
        task_id = _extract_task_id(res)
        state.update(flow_id, status="step1_waiting", step="step1_waiting", callback_prefix=req.callback_prefix)
        state.log(flow_id, f"Step1 已提交 (task_id: {task_id})，等待 AIGC 回调...")
        return {"ok": True, "flow_id": flow_id}
    except Exception as e:
        state.update(flow_id, status="failed", error=str(e))
        state.log(flow_id, f"Step1 提交失败: {e}")
        return {"ok": False, "error": str(e)}

def extract_image_urls(body) -> List[str]:
    urls = []
    seen = set()
    noise_keywords = ["callback", "webhook", "ngrok"]

    def is_noise(u):
        return any(k in u.lower() for k in noise_keywords)

    def push(u):
        u = u.strip()
        if u and u.startswith("http") and u not in seen and not is_noise(u):
            seen.add(u)
            urls.append(u)

    def walk(v, key_hint=""):
        if v is None or isinstance(v, str):
            return
        if isinstance(v, list):
            for item in v:
                walk(item, key_hint)
            return
        if isinstance(v, dict):
            direct_keys = ["url", "image", "image_url", "output", "output_url",
                           "output_image", "result_url", "resource_url"]
            hint_lower = (key_hint or "").lower()
            result_context = any(k in hint_lower for k in ["result", "output", "image"])
            if "url" in v and isinstance(v["url"], str) and result_context:
                push(v["url"])
            for dk in direct_keys:
                if dk in v and isinstance(v[dk], str) and (result_context or dk != "url"):
                    push(v[dk])
            for k2, v2 in v.items():
                if k2 in ("prompt", "parameters", "input", "callback_url", "watermark_img"):
                    continue
                walk(v2, k2)

    walk(body)
    if not urls:
        import re
        raw = json.dumps(body) if isinstance(body, dict) else str(body)
        for u in re.findall(r'https?://[^\s"\'\\]+', raw):
            if not is_noise(u):
                push(u)
    return urls

def extract_callback_error(body) -> str:
    if not isinstance(body, dict):
        return ""
    data = body.get("data", {}) if isinstance(body.get("data"), dict) else {}
    parts = []
    for k in ["task_status", "task_code", "id_task", "log_id", "message", "error"]:
        v = body.get(k)
        if v not in (None, "", [], {}):
            parts.append(f"{k}={v}")
    for k in ["task_status", "task_code", "id_task", "log_id", "message", "error"]:
        v = data.get(k) if isinstance(data, dict) else None
        if v not in (None, "", [], {}):
            parts.append(f"data.{k}={v}")
    if not parts:
        return ""
    # 去重并限制长度，避免日志被超长回调刷屏
    uniq = []
    seen = set()
    for p in parts:
        if p not in seen:
            seen.add(p)
            uniq.append(p)
    return "; ".join(uniq)[:500]

@app.post("/api/webhook/step1")
async def webhook_step1(flow_id: str, request: Request, background_tasks: BackgroundTasks):
    print(f"[WEBHOOK] Step1 回调收到! flow_id={flow_id}")
    try:
        body = await request.json()
        print(f"[WEBHOOK] Step1 body keys: {list(body.keys()) if isinstance(body, dict) else type(body)}")
        err_info = extract_callback_error(body)
        if err_info:
            state.log(flow_id, f"Step1 回调状态: {err_info}")
        urls = extract_image_urls(body)
        if not urls:
            msg = "Step1回调未返回图片"
            if err_info:
                msg = f"{msg}; {err_info}"
            state.log(flow_id, f"Step1 回调无图片: {err_info or '无附加错误信息'}")
            state.update(flow_id, status="failed", error=msg[:500])
            return {"ok": False}
        state.log(flow_id, f"Step1 完成，收到 {len(urls)} 张候选图")
        if len(urls) == 1:
            state.log(flow_id, "仅1张结果，自动继续...")
            state.update(flow_id, step="step1_processing")
            background_tasks.add_task(run_step2, flow_id, urls[0])
        else:
            state.update(flow_id, status="step1_pick", step1_urls=urls)
            state.log(flow_id, f"多张候选图待选择: {len(urls)} 张")
        return {"ok": True}
    except Exception as e:
        print(e)
        return {"error": str(e)}

async def run_step2(flow_id, step1_url):
    try:
        if is_flow_cancelled(flow_id):
            return
        state.log(flow_id, "下载 Step1 图片中...")
        state.update(flow_id, step="downloading")
        t0 = time.time()
        result = await asyncio.to_thread(process_step1_hole, step1_url)
        if not result:
            state.log(flow_id, "Step1 图片处理失败（下载或解析异常）")
            state.update(flow_id, status="failed", error="图片处理失败")
            return
        if is_flow_cancelled(flow_id):
            return
        swapped, hole = result
        dt = round(time.time() - t0, 1)
        state.log(flow_id, f"图片处理完成 ({dt}s): 归一化→左右互换→挖洞")
        state.update(flow_id, swapped_b64=swapped, step="submitting_step2")

        state.log(flow_id, "提交 Step2 补图任务到 AIGC...")
        flow = state.get(flow_id)
        cb_prefix = flow.get("callback_prefix", "")
        payload = {
            "tenant_id": TENANT_ID, "user_id": USER_ID, "app_id": APP_ID,
            "app_kind": APP_KIND, "app_name": APP_NAME,
            "aigc_category": "image_to_image",
            "model_version_id": PANO_FILL_MODEL_VERSION_ID,
            "input_images": [hole],
            "parameters": {"prompt": PANO_FILL_PROMPT},
            "callback_url": f"{cb_prefix}/api/webhook/step2?flow_id={flow_id}"
        }
        res = await call_aigc(payload)
        task_id = _extract_task_id(res)
        state.update(flow_id, status="step2_waiting", step="step2_waiting")
        state.log(flow_id, f"Step2 已提交 (task_id: {task_id})，等待回调...")
    except Exception as e:
        state.log(flow_id, f"Step2 流程异常: {e}")
        state.update(flow_id, status="failed", error=str(e))

@app.post("/api/webhook/step2")
async def webhook_step2(flow_id: str, request: Request, background_tasks: BackgroundTasks):
    print(f"[WEBHOOK] Step2 回调收到! flow_id={flow_id}")
    try:
        flow = state.get(flow_id) or {}
        if flow.get("status") in ("completed", "cancelled"):
            state.log(flow_id, "Step2 重复回调已忽略（任务已结束）")
            return {"ok": True, "ignored": True}
        if flow.get("step") == "composing" or flow.get("status") == "composing":
            state.log(flow_id, "Step2 重复回调已忽略（正在合成）")
            return {"ok": True, "ignored": True}
        body = await request.json()
        print(f"[WEBHOOK] Step2 body keys: {list(body.keys()) if isinstance(body, dict) else type(body)}")
        err_info = extract_callback_error(body)
        if err_info:
            state.log(flow_id, f"Step2 回调状态: {err_info}")
        urls = extract_image_urls(body)
        if not urls:
            msg = "Step2回调未返回图片"
            if err_info:
                msg = f"{msg}; {err_info}"
            state.log(flow_id, f"Step2 回调无图片: {err_info or '无附加错误信息'}")
            state.update(flow_id, status="failed", error=msg[:500])
            return {"ok": False}
        state.log(flow_id, f"Step2 回调收到 {len(urls)} 张补图结果")
        state.update(flow_id, status="composing", step="composing")
        background_tasks.add_task(run_final_compose, flow_id, urls[0])
        return {"ok": True}
    except Exception as e:
        state.log(flow_id, f"Step2 回调处理异常: {e}")
        return {"error": str(e)}

async def run_final_compose(flow_id, fill_url):
    try:
        if is_flow_cancelled(flow_id):
            return
        flow = state.get(flow_id) or {}
        if flow.get("status") == "completed":
            state.log(flow_id, "重复合成请求已忽略（任务已完成）")
            return
        state.log(flow_id, "下载补图结果并开始合成...")
        t0 = time.time()
        flow = state.get(flow_id) or {}
        swapped = flow.get("swapped_b64")
        if not swapped:
            state.log(flow_id, "合成失败：缺少 swapped_b64 中间结果")
            state.update(flow_id, status="failed", error="缺少中间图")
            return
        final = await asyncio.to_thread(process_step2_compose, swapped, fill_url)
        if not final:
            state.log(flow_id, "合成失败：图片处理返回空")
            state.update(flow_id, status="failed", error="合成失败")
            return
        dt = round(time.time() - t0, 1)
        state.update(flow_id, status="completed", result_url=final, step="done")
        state.log(flow_id, f"最终全景合成完毕 ({dt}s)")
    except Exception as e:
        state.log(flow_id, f"合成失败: {e}")
        state.update(flow_id, status="failed", error=str(e))

class RenderRequest(BaseModel):
    image_url: str
    callback_prefix: str

@app.post("/api/render")
async def start_render(req: RenderRequest, background_tasks: BackgroundTasks, user: Optional[dict] = Depends(get_current_user)):
    user_id = user["sub"] if user else None
    flow_id = state.create_flow(user_id=user_id)
    state.update(flow_id, status="rendering", step="downloading", callback_prefix=req.callback_prefix)
    state.log(flow_id, "开始修缝渲染流程")
    state.log(flow_id, f"源图: {req.image_url[:80]}...")
    background_tasks.add_task(run_step2, flow_id, req.image_url)
    return {"ok": True, "flow_id": flow_id}

@app.get("/api/flow/{flow_id}")
async def get_flow_status(flow_id: str):
    flow = state.get(flow_id)
    if flow:
        return {k: v for k, v in flow.items() if k != "swapped_b64"}
    sb = get_sb()
    if sb:
        try:
            result = sb.table("workflows").select("*").eq("id", flow_id).execute()
            if result.data:
                row = result.data[0]
                state.workflows[flow_id] = row
                return {k: v for k, v in row.items() if k != "swapped_b64"}
        except Exception:
            pass
    return {}

@app.post("/api/flow/{flow_id}/cancel")
async def cancel_flow(flow_id: str, user=Depends(require_user)):
    flow = state.get(flow_id)
    if flow:
        flow_user_id = flow.get("user_id")
        if flow_user_id and flow_user_id != user["sub"]:
            raise HTTPException(403, "无权限停止该任务")
        state.update(flow_id, status="cancelled", step="cancelled", error="用户手动停止任务")
        state.log(flow_id, f"任务已被用户({user.get('name', 'unknown')})手动停止")
        return {"ok": True}

    sb = get_sb()
    if not sb:
        return {"ok": False, "message": "任务不存在"}
    try:
        result = sb.table("workflows").select("*").eq("id", flow_id).eq("user_id", user["sub"]).limit(1).execute()
        if not result.data:
            raise HTTPException(404, "任务不存在")
        sb.table("workflows").update({
            "status": "cancelled",
            "step": "cancelled",
            "error": "用户手动停止任务",
        }).eq("id", flow_id).eq("user_id", user["sub"]).execute()
        state.workflows[flow_id] = {
            **result.data[0],
            "status": "cancelled",
            "step": "cancelled",
            "error": "用户手动停止任务",
        }
        return {"ok": True}
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(500, "停止任务失败")

class TempImageRequest(BaseModel):
    data_url: str
    callback_prefix: str

@app.post("/api/temp-image")
async def create_temp_image(req: TempImageRequest, user=Depends(require_user)):
    if not req.callback_prefix.strip():
        raise HTTPException(400, "callback_prefix 不能为空")
    img_id = store_temp_image_data_url(req.data_url)
    return {"ok": True, "url": f"{req.callback_prefix}/api/temp-image/{img_id}"}

@app.post("/api/temp-image-upload")
async def create_temp_image_upload(
    callback_prefix: str = Form(...),
    file: UploadFile = File(...),
    user=Depends(require_user),
):
    if not callback_prefix.strip():
        raise HTTPException(400, "callback_prefix 不能为空")
    content = await file.read()
    if not content:
        raise HTTPException(400, "上传图片为空")
    media_type = file.content_type or "image/png"
    img_id = f"tmp_{int(time.time())}_{os.urandom(4).hex()}"
    _cleanup_temp_images()
    temp_images[img_id] = {
        "content": content,
        "media_type": media_type,
        "expire_at": time.time() + 1800,
    }
    return {"ok": True, "url": f"{callback_prefix}/api/temp-image/{img_id}"}

@app.get("/api/temp-image/{img_id}")
async def get_temp_image(img_id: str):
    _cleanup_temp_images()
    info = temp_images.get(img_id)
    if not info:
        raise HTTPException(404, "图片不存在或已过期")
    return Response(content=info["content"], media_type=info["media_type"])

# --- 超清处理 ---
BANANA2_PROMPT = "这是一张360全景图，是一张等距柱状投影图，请将这张图片进行超清处理，并修复图片中不合理的部分，如文字错误，道具方向，方向错乱，光影错误等问题，不要改变图片的比例，透视关系，构图方式等，除非不符合360度全景图的特点"

class UpscaleRequest(BaseModel):
    image_url: str
    mode: str = "fast"  # "fast" or "banana2"
    scale: int = 2  # only for fast mode
    callback_prefix: str

@app.post("/api/upscale")
async def start_upscale(req: UpscaleRequest, background_tasks: BackgroundTasks, user: Optional[dict] = Depends(get_current_user)):
    user_id = user["sub"] if user else None
    if not req.callback_prefix.strip():
        raise HTTPException(400, "callback_prefix 不能为空")
    flow_id = state.create_flow(user_id=user_id)
    state.update(flow_id, callback_prefix=req.callback_prefix)

    if req.mode == "banana2":
        state.update(flow_id, status="upscaling", step="banana2_submitting")
        state.log(flow_id, f"Banana 2 超清处理: gemini-3.1-flash-image, size=4K")
        background_tasks.add_task(run_upscale_banana2, flow_id, req.image_url)
    else:
        state.update(flow_id, status="upscaling", step="fast_submitting")
        state.log(flow_id, f"快速超清处理: super_resolution_v2, scale={req.scale}x")
        background_tasks.add_task(run_upscale_fast, flow_id, req.image_url, req.scale)

    return {"ok": True, "flow_id": flow_id}

async def run_upscale_fast(flow_id, image_url, scale):
    try:
        if is_flow_cancelled(flow_id):
            return
        flow = state.get(flow_id) or {}
        cb_prefix = (flow.get("callback_prefix") or "").strip()
        payload = {
            "tenant_id": TENANT_ID, "user_id": USER_ID, "app_id": APP_ID,
            "app_kind": "pg_superresolution", "app_name": APP_NAME,
            "aigc_category": "img_super_resolution",
            "model_version_id": "super_resolution_v2",
            "input_images": [image_url],
            "parameters": {
                "resource_ids": None,
                "scale": scale,
                "color_fix": False,
                "bg_fix": True,
                "visibility": 0.6,
                "gamma": 1,
                "satur": 1,
                "model_a": "A",
                "model_b": "B",
                "version": "",
                "use_ws": False,
            },
        }
        if cb_prefix:
            payload["callback_url"] = f"{cb_prefix}/api/webhook/upscale?flow_id={flow_id}"
        res = await call_aigc(payload, url=AIGC_PUBLIC_CREATE_URL)
        task_id = _extract_task_id(res)
        state.update(flow_id, step="fast_waiting")
        state.log(flow_id, f"快速超清已提交 (task_id: {task_id})，等待回调...")
    except Exception as e:
        state.log(flow_id, f"快速超清异常: {e}")
        state.update(flow_id, status="failed", error=str(e))

async def run_upscale_banana2(flow_id, image_url):
    try:
        if is_flow_cancelled(flow_id):
            return
        flow = state.get(flow_id) or {}
        cb_prefix = (flow.get("callback_prefix") or "").strip()
        payload = {
            "tenant_id": TENANT_ID, "user_id": USER_ID, "app_id": APP_ID,
            "app_kind": APP_KIND, "app_name": APP_NAME,
            "aigc_category": "image_to_image",
            "model_version_id": "gemini-3.1-flash-image-preview",
            "input_images": [image_url],
            "parameters": {
                "prompt": BANANA2_PROMPT,
                "size": "4K",
            },
        }
        if cb_prefix:
            payload["callback_url"] = f"{cb_prefix}/api/webhook/upscale?flow_id={flow_id}"
        res = await call_aigc(payload)
        task_id = _extract_task_id(res)
        state.update(flow_id, step="banana2_waiting")
        state.log(flow_id, f"Banana 2 超清已提交 (task_id: {task_id})，等待回调...")
    except Exception as e:
        state.log(flow_id, f"Banana 2 超清异常: {e}")
        state.update(flow_id, status="failed", error=str(e))

@app.post("/api/webhook/upscale")
async def webhook_upscale(flow_id: str, request: Request):
    print(f"[WEBHOOK] Upscale 回调收到! flow_id={flow_id}")
    try:
        if is_flow_cancelled(flow_id):
            return {"ok": True, "cancelled": True}
        body = await request.json()
        err_info = extract_callback_error(body)
        if err_info:
            state.log(flow_id, f"超清回调状态: {err_info}")
        urls = extract_image_urls(body)
        if not urls:
            msg = "超清回调未返回图片"
            if err_info:
                msg = f"{msg}; {err_info}"
            state.log(flow_id, f"超清回调无图片: {err_info or '无附加错误信息'}")
            state.update(flow_id, status="failed", error=msg[:500])
            return {"ok": False}
        state.log(flow_id, f"超清完成，回调返回 {len(urls)} 张结果")
        state.update(flow_id, status="completed", result_url=urls[0], step="done")
        return {"ok": True}
    except Exception as e:
        state.log(flow_id, f"超清回调处理异常: {e}")
        return {"error": str(e)}

@app.get("/health")
def health():
    return {"status": "ok", "db": sb_available()}

if __name__ == "__main__":
    uvicorn.run("main:app", host="0.0.0.0", port=22356, reload=True)
