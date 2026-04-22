import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Camera, ChevronLeft, ChevronRight, Download, Eye, EyeOff, FolderOpen, Grid, Image, ImagePlus, Link, Loader2, LogOut, Maximize, RotateCcw, Sparkles, Terminal, Upload, User, Zap, X } from 'lucide-react';
import { clsx } from 'clsx';

const DEFAULT_PANO = 'https://pannellum.org/images/alma.jpg';
const FOCAL_PRESETS = [24, 35, 50, 85, 135];
const focalToHfov = f => Math.max(10, Math.min(120, 2400 / f));

const DEFAULT_CAM_PARAMS = {
  exposure: 100, contrast: 100, saturate: 100, temp: 0,
  sharpen: 0, clarity: 0, vignette: 0, grain: 0,
};

const FILTER_PRESETS = [
  { name: '默认',   ...DEFAULT_CAM_PARAMS },
  { name: '日系',   exposure: 108, contrast: 90, saturate: 85, temp: -8, sharpen: 10, clarity: 15, vignette: 0, grain: 10 },
  { name: '电影',   exposure: 95, contrast: 120, saturate: 90, temp: 5, sharpen: 20, clarity: 30, vignette: 40, grain: 15 },
  { name: '胶片',   exposure: 105, contrast: 95, saturate: 80, temp: 10, sharpen: 5, clarity: 10, vignette: 30, grain: 45 },
  { name: '暗调',   exposure: 80, contrast: 130, saturate: 75, temp: -5, sharpen: 25, clarity: 40, vignette: 60, grain: 5 },
  { name: '鲜艳',   exposure: 105, contrast: 110, saturate: 150, temp: 0, sharpen: 30, clarity: 25, vignette: 10, grain: 0 },
  { name: '黑白',   exposure: 100, contrast: 120, saturate: 0, temp: 0, sharpen: 20, clarity: 35, vignette: 25, grain: 20 },
];

const API_BASE = import.meta.env.VITE_API_BASE || 'http://localhost:22356';

function getToken() { return localStorage.getItem('ima_token'); }
function setToken(t) { if (t) localStorage.setItem('ima_token', t); else localStorage.removeItem('ima_token'); }
function getUser() { try { return JSON.parse(localStorage.getItem('ima_user')); } catch { return null; } }
function setUserStore(u) { if (u) localStorage.setItem('ima_user', JSON.stringify(u)); else localStorage.removeItem('ima_user'); }
function getHistoryCache() { try { return JSON.parse(localStorage.getItem('ima_history_cache') || '[]'); } catch { return []; } }
function setHistoryCache(items) { try { localStorage.setItem('ima_history_cache', JSON.stringify(items || [])); } catch {} }

function authHeaders() {
  const t = getToken();
  return t ? { 'Authorization': `Bearer ${t}` } : {};
}

async function apiFetch(path, opts = {}) {
  const { timeoutMs, ...rest } = opts;
  const headers = { 'Content-Type': 'application/json', 'ngrok-skip-browser-warning': '1', ...authHeaders(), ...(opts.headers || {}) };
  const controller = new AbortController();
  const timer = timeoutMs ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetch(`${API_BASE}${path}`, { ...rest, headers, signal: rest.signal || controller.signal });
    return res;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function dataUrlToBlob(dataUrl) {
  const res = await fetch(dataUrl);
  return await res.blob();
}

/* WebGL canvas 默认不保留绘制缓冲，导致 toDataURL 拿到黑图。
   在 Pannellum 初始化之前劫持 getContext，强制开启 preserveDrawingBuffer */
if (!window.__pdbPatched) {
  window.__pdbPatched = true;
  const orig = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, attrs) {
    if (type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl') {
      attrs = Object.assign({}, attrs, { preserveDrawingBuffer: true });
    }
    return orig.call(this, type, attrs);
  };
}

function parseAspect(s) {
  const [w, h] = s.split(':').map(Number);
  return (w && h) ? w / h : 16 / 9;
}

function calcFinder(aspect, ww, wh, camMode) {
  const ratio = parseAspect(aspect);
  const isPortrait = ratio < 1;
  const availH = camMode ? wh - 52 - 120 : wh;
  const maxW = ww * (isPortrait ? 0.45 : 0.6);
  const maxH = availH * (isPortrait ? 0.92 : 0.88);
  let w, h;
  if (isPortrait) {
    h = maxH; w = h * ratio;
    if (w > maxW) { w = maxW; h = w / ratio; }
  } else {
    w = maxW; h = w / ratio;
    if (h > maxH) { h = maxH; w = h * ratio; }
  }
  return { w, h };
}

function ZoomWheel({ focal, onDown }) {
  const ribCount = 24;
  const pct = (focal - 18) / (200 - 18);
  const offset = pct * ribCount * 8;

  return (
    <div onPointerDown={onDown}
      className="relative cursor-ns-resize touch-none select-none flex flex-col items-center gap-1">
      <div className="relative overflow-hidden rounded-lg"
        style={{
          width: 48, height: 180,
          background: 'linear-gradient(90deg, #1a1a1a 0%, #2a2a2a 30%, #333 50%, #2a2a2a 70%, #1a1a1a 100%)',
          boxShadow: 'inset 2px 0 4px rgba(0,0,0,0.5), inset -2px 0 4px rgba(0,0,0,0.5), 0 4px 12px rgba(0,0,0,0.5)',
          border: '1px solid rgba(255,255,255,0.06)',
        }}>
        {/* 上下渐隐遮罩 */}
        <div className="absolute inset-x-0 top-0 h-10 z-10 pointer-events-none"
          style={{ background: 'linear-gradient(180deg, #111 0%, transparent 100%)' }} />
        <div className="absolute inset-x-0 bottom-0 h-10 z-10 pointer-events-none"
          style={{ background: 'linear-gradient(0deg, #111 0%, transparent 100%)' }} />
        {/* 拨轮齿条 */}
        <div className="absolute inset-x-0" style={{ top: -offset }}>
          {[...Array(ribCount * 2)].map((_, i) => (
            <div key={i} className="flex items-center justify-center" style={{ height: 8 }}>
              <div style={{
                width: '80%', height: i % 4 === 0 ? 3 : 1.5,
                borderRadius: 2,
                background: i % 4 === 0
                  ? 'linear-gradient(90deg, rgba(255,255,255,0.05), rgba(255,255,255,0.2), rgba(255,255,255,0.05))'
                  : 'linear-gradient(90deg, rgba(255,255,255,0.02), rgba(255,255,255,0.1), rgba(255,255,255,0.02))',
              }} />
            </div>
          ))}
        </div>
        {/* 中心高亮线 */}
        <div className="absolute left-0 right-0 top-1/2 -translate-y-1/2 h-[2px] z-20"
          style={{ background: 'rgba(255,200,50,0.5)', boxShadow: '0 0 8px rgba(255,200,50,0.3)' }} />
      </div>
      {/* 焦距数值 */}
      <div className="text-[14px] font-mono font-bold tabular-nums text-white"
        style={{ textShadow: '0 1px 6px rgba(0,0,0,1)' }}>
        {Math.round(focal)}mm
      </div>
    </div>
  );
}

function HSlider({ label, value, min, max, onChange }) {
  return (
    <div className="flex items-center gap-2 min-w-0">
      <span className="text-[11px] text-zinc-300 w-8 shrink-0 text-right font-medium"
        style={{ textShadow: '0 1px 3px rgba(0,0,0,0.8)' }}>{label}</span>
      <input type="range" min={min} max={max} value={value}
        onChange={e => onChange(Number(e.target.value))}
        className="w-24 h-1.5 accent-amber-400 appearance-none bg-white/15 rounded-full" />
      <span className="text-[11px] font-mono text-zinc-100 w-7 shrink-0 tabular-nums"
        style={{ textShadow: '0 1px 3px rgba(0,0,0,0.8)' }}>{value}</span>
    </div>
  );
}

export default function App() {
  const cachedHistory = getHistoryCache();
  const initialHistory = cachedHistory.length > 0 ? cachedHistory : [{ id: 'default', url: DEFAULT_PANO, status: 'ready' }];
  const initialRenderedCount = initialHistory.filter(h => h.status === 'rendered' || h.status === 'ready').length;
  const initialPendingCount = initialHistory.filter(h => h.status === 'pending' || h.status === 'rendering').length;
  const [authUser, setAuthUser] = useState(getUser());
  const [showLogin, setShowLogin] = useState(false);
  const [loginMode, setLoginMode] = useState('login');
  const [loginUsername, setLoginUsername] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [loginInviteCode, setLoginInviteCode] = useState('');
  const [loginError, setLoginError] = useState('');
  const [loginLoading, setLoginLoading] = useState(false);

  const [mode, setMode] = useState('generate');
  const [imageUrl, setImageUrl] = useState(initialHistory[0]?.finalUrl || initialHistory[0]?.url || DEFAULT_PANO);
  const [history, setHistory] = useState(initialHistory);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [prompt, setPrompt] = useState('');
  const [showGrid, setShowGrid] = useState(true);
  const [winW, setWinW] = useState(window.innerWidth);
  const [winH, setWinH] = useState(window.innerHeight);
  const [ready, setReady] = useState(false);
  const [shots, setShots] = useState([]);
  const [albumOpen, setAlbumOpen] = useState(false);
  const [shotAnim, setShotAnim] = useState(null);
  const [preview, setPreview] = useState(null);

  const [generating, setGenerating] = useState(false);
  const [flowId, setFlowId] = useState(null);
  const [upscaleFlowId, setUpscaleFlowId] = useState(null);
  const [genLogs, setGenLogs] = useState([]);
  const [showDebug, setShowDebug] = useState(false);
  const [upscaleMode, setUpscaleMode] = useState('fast');
  const [upscaleScale, setUpscaleScale] = useState(2);
  const [upscaling, setUpscaling] = useState(false);
  const [livePhase, setLivePhase] = useState(null);
  const [elapsed, setElapsed] = useState(0);
  const renderPollsRef = useRef({});
  const upscalePollRef = useRef(null);
  const tempUrlCacheRef = useRef(new Map());
  const [callbackUrl, setCallbackUrl] = useState('https://marcellus-unrelieved-derangedly.ngrok-free.dev');
  const [urlInput, setUrlInput] = useState('');
  const [showUrlInput, setShowUrlInput] = useState(false);
  const [historyCollapsed, setHistoryCollapsed] = useState(false);
  const [historyTab, setHistoryTab] = useState(initialRenderedCount > 0 ? 'rendered' : (initialPendingCount > 0 ? 'pending' : 'rendered'));
  const [confirmRenderId, setConfirmRenderId] = useState(null);
  const [toolbarCollapsed, setToolbarCollapsed] = useState(false);
  const [refImageUrl, setRefImageUrl] = useState('');
  const fileInputRef = useRef(null);
  const refImageInputRef = useRef(null);
  const pollRef = useRef(null);
  const seenLogCount = useRef(0);
  const debugEndRef = useRef(null);

  // --- Auth ---
  const handleAuth = async () => {
    setLoginError('');
    setLoginLoading(true);
    try {
      const endpoint = loginMode === 'register' ? '/api/auth/register' : '/api/auth/login';
      const body = { username: loginUsername, password: loginPassword };
      if (loginMode === 'register') body.invite_code = loginInviteCode;
      let res = null;
      let lastErr = null;
      for (let i = 0; i < 3; i++) {
        try {
          res = await fetch(`${API_BASE}${endpoint}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'ngrok-skip-browser-warning': '1' },
            body: JSON.stringify(body),
          });
          break;
        } catch (e) {
          lastErr = e;
          await new Promise(r => setTimeout(r, 400 * (i + 1)));
        }
      }
      if (!res) throw lastErr || new Error('后端连接失败');
      const data = await res.json();
      if (!res.ok) { setLoginError(data.detail || '操作失败'); setLoginLoading(false); return; }
      if (!data.ok) { setLoginError(data.message || '操作失败'); setLoginLoading(false); return; }
      setToken(data.token);
      setUserStore(data.user);
      setAuthUser(data.user);
      setShowLogin(false);
      setLoginUsername('');
      setLoginPassword('');
      setLoginInviteCode('');
    } catch (e) {
      setLoginError('网络错误: ' + e.message + '（后端隧道可能断开）');
    }
    setLoginLoading(false);
  };

  const handleLogout = () => {
    setToken(null);
    setUserStore(null);
    setAuthUser(null);
    setHistory([{ id: 'default', url: DEFAULT_PANO, status: 'ready' }]);
  };

  const [showAdmin, setShowAdmin] = useState(false);
  const [invitePassword, setInvitePassword] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [inviteExpiry, setInviteExpiry] = useState(0);
  const [inviteLoading, setInviteLoading] = useState(false);
  const [inviteError, setInviteError] = useState('');

  const isAdmin = authUser?.role === 'admin';

  const generateInvite = async () => {
    setInviteError('');
    setInviteLoading(true);
    try {
      const res = await fetch(`${API_BASE}/api/admin/generate-invite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'ngrok-skip-browser-warning': '1' },
        body: JSON.stringify({ password: invitePassword }),
      });
      const data = await res.json();
      if (!res.ok) { setInviteError(data.detail || '生成失败'); setInviteLoading(false); return; }
      setInviteCode(data.code);
      setInviteExpiry(Date.now() + data.expires_in * 1000);
    } catch (e) { setInviteError('网络错误'); }
    setInviteLoading(false);
  };

  // --- History persistence ---
  const loadHistory = async () => {
    if (!getToken()) return;
    setHistoryLoading(true);
    setHistoryError('');
    try {
      const res = await apiFetch('/api/panoramas', { timeoutMs: 20000 });
      if (res.status === 401) {
        setToken(null);
        setUserStore(null);
        setAuthUser(null);
        setShowLogin(true);
        setHistory([{ id: 'default', url: DEFAULT_PANO, status: 'ready' }]);
        setHistoryLoading(false);
        return;
      }
      if (res.ok) {
        const data = await res.json();
        if (data.items?.length > 0) {
          const items = data.items.map(p => ({
            id: p.id, url: p.url, status: p.status,
            finalUrl: p.final_url, prompt: p.prompt,
          }));
          setHistory(items);
          const first = items[0];
          setImageUrl(first.finalUrl || first.url);
          const renderedCount = items.filter(h => h.status === 'rendered' || h.status === 'ready').length;
          const pendingCount = items.filter(h => h.status === 'pending' || h.status === 'rendering').length;
          if (renderedCount > 0) setHistoryTab('rendered');
          else if (pendingCount > 0) setHistoryTab('pending');
        }
      } else {
        setHistoryError(`加载失败 (${res.status})`);
      }
    } catch {
      try {
        // ngrok 链路偶发抖动时重试一次，避免误报超时
        const retry = await apiFetch('/api/panoramas', { timeoutMs: 20000 });
        if (retry.status === 401) {
          setToken(null);
          setUserStore(null);
          setAuthUser(null);
          setShowLogin(true);
          setHistory([{ id: 'default', url: DEFAULT_PANO, status: 'ready' }]);
          setHistoryLoading(false);
          return;
        }
        if (retry.ok) {
          const data = await retry.json();
          if (data.items?.length > 0) {
            const items = data.items.map(p => ({
              id: p.id, url: p.url, status: p.status,
              finalUrl: p.final_url, prompt: p.prompt,
            }));
            setHistory(items);
            const first = items[0];
            setImageUrl(first.finalUrl || first.url);
            const renderedCount = items.filter(h => h.status === 'rendered' || h.status === 'ready').length;
            const pendingCount = items.filter(h => h.status === 'pending' || h.status === 'rendering').length;
            if (renderedCount > 0) setHistoryTab('rendered');
            else if (pendingCount > 0) setHistoryTab('pending');
          }
          setHistoryLoading(false);
          return;
        }
      } catch {}
      setHistoryError('历史加载超时，请检查后端/网络');
    }
    setHistoryLoading(false);
  };

  const savePanorama = async (item) => {
    if (!getToken()) return;
    try {
      await apiFetch('/api/panoramas', {
        method: 'POST',
        body: JSON.stringify({
          id: item.id, url: item.url, status: item.status,
          final_url: item.finalUrl || null, prompt: item.prompt || null,
        }),
      });
    } catch {}
  };

  const updatePanorama = async (id, updates) => {
    if (!getToken()) return;
    try {
      await apiFetch(`/api/panoramas/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(updates),
      });
    } catch {}
  };

  const deleteHistoryItem = async (id) => {
    setHistory(prev => prev.filter(h => h.id !== id));
    if (getToken()) {
      try {
        const res = await apiFetch(`/api/panoramas/${id}`, { method: 'DELETE' });
        console.log('[delete]', id, res.status);
      } catch (e) { console.error('[delete error]', e); }
    }
  };

  const ensureRemoteImageUrl = async (imgUrl) => {
    if (!imgUrl) throw new Error('图片地址为空');
    if (imgUrl.startsWith('http://') || imgUrl.startsWith('https://')) return imgUrl;
    if (!callbackUrl.trim()) throw new Error('缺少 Callback URL，无法生成临时图片链接');
    if (tempUrlCacheRef.current.has(imgUrl)) return tempUrlCacheRef.current.get(imgUrl);

    let blob = null;
    if (imgUrl.startsWith('blob:')) {
      blob = await fetch(imgUrl).then(r => r.blob());
    } else if (String(imgUrl).startsWith('data:image')) {
      blob = await dataUrlToBlob(imgUrl);
    } else {
      throw new Error('仅支持 http(s)/blob/data:image 图片地址');
    }

    const form = new FormData();
    form.append('callback_prefix', callbackUrl);
    form.append('file', blob, 'upscale-source.png');
    const res = await fetch(`${API_BASE}/api/temp-image-upload`, {
      method: 'POST',
      headers: { ...authHeaders(), 'ngrok-skip-browser-warning': '1' },
      body: form,
    });
    const data = await res.json();
    if (!res.ok || !data?.ok || !data?.url) {
      throw new Error(data?.detail || data?.message || '临时图片上传失败');
    }
    tempUrlCacheRef.current.set(imgUrl, data.url);
    return data.url;
  };

  const cancelFlow = async (fid) => {
    if (!fid) return;
    try {
      await apiFetch(`/api/flow/${fid}/cancel`, { method: 'POST' });
    } catch {}
  };

  const stopGenerateTask = async () => {
    if (!flowId) return;
    await cancelFlow(flowId);
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
    addLog('已手动停止生成任务');
    setGenerating(false);
    setFlowId(null);
    setLivePhase(null);
  };

  const stopUpscaleTask = async () => {
    if (!upscaleFlowId) return;
    await cancelFlow(upscaleFlowId);
    if (upscalePollRef.current) {
      clearInterval(upscalePollRef.current);
      upscalePollRef.current = null;
    }
    addLog('已手动停止超清任务');
    setUpscaling(false);
    setUpscaleFlowId(null);
    setLivePhase(null);
  };

  const stopRenderTask = async (historyId) => {
    const item = history.find(h => h.id === historyId);
    const rid = item?.renderId;
    if (!rid) return;
    await cancelFlow(rid);
    const timer = renderPollsRef.current[historyId];
    if (timer) {
      clearInterval(timer);
      delete renderPollsRef.current[historyId];
    }
    setHistory(prev => prev.map(h => h.id === historyId ? { ...h, status: 'pending', renderId: null } : h));
    updatePanorama(historyId, { status: 'pending' });
    addLog('已手动停止渲染任务');
    setLivePhase(null);
  };

  const stopAnyTask = async () => {
    if (generating && flowId) {
      await stopGenerateTask();
      return;
    }
    if (upscaling && upscaleFlowId) {
      await stopUpscaleTask();
      return;
    }
    const renderingItem = history.find(h => h.status === 'rendering' && h.renderId);
    if (renderingItem) {
      await stopRenderTask(renderingItem.id);
    }
  };

  const startUpscale = async (imgUrl, mode, scale) => {
    if (requireLogin()) return;
    if (!imgUrl) { addLog('没有可处理的图片'); return; }
    if (!callbackUrl.trim()) { addLog('错误: 请在调试面板设置 Callback URL (ngrok地址)'); setShowDebug(true); return; }
    setUpscaling(true);
    setUpscaleFlowId(null);
    addLog(`开始${mode === 'banana2' ? 'Banana 2' : '快速'}超清处理...`);
    try {
      const t0 = Date.now();
      addLog('上传临时图片中...');
      const remoteImgUrl = await ensureRemoteImageUrl(imgUrl);
      addLog(`图片URL准备完成 (${Math.round((Date.now() - t0) / 1000)}s)，提交超清任务...`);
      const res = await apiFetch('/api/upscale', {
        method: 'POST',
        body: JSON.stringify({ image_url: remoteImgUrl, mode, scale, callback_prefix: callbackUrl }),
      });
      const data = await res.json();
      if (data.ok && data.flow_id) {
        addLog(`超清任务提交成功，轮询中...`);
        setUpscaleFlowId(data.flow_id);
        startUpscalePolling(data.flow_id);
      } else {
        addLog(`超清提交失败: ${JSON.stringify(data)}`);
        setUpscaling(false);
        setUpscaleFlowId(null);
      }
    } catch (e) {
      addLog(`超清请求错误: ${e.message}`);
      setUpscaling(false);
      setUpscaleFlowId(null);
    }
  };

  const startUpscalePolling = (fid) => {
    if (upscalePollRef.current) clearInterval(upscalePollRef.current);
    let done = false;
    const timer = setInterval(async () => {
      if (done) return;
      try {
        const res = await apiFetch(`/api/flow/${fid}`);
        const data = await res.json();
        if (!data.id) return;
        const logs = data.logs || [];
        logs.forEach(l => {
          if (!l._seen) { addLog(`[超清] ${l.msg}`); l._seen = true; }
        });
        if (data.status === 'completed' && data.result_url) {
          done = true;
          clearInterval(timer);
          addLog('超清完成!');
          setImageUrl(data.result_url);
          const item = { id: makeId(), url: data.result_url, status: 'rendered', finalUrl: data.result_url };
          savePanorama(item);
          setHistory(prev => [item, ...prev]);
          setUpscaling(false);
          setUpscaleFlowId(null);
        } else if (data.status === 'failed') {
          done = true;
          clearInterval(timer);
          addLog(`超清失败: ${data.error || '未知'}`);
          setUpscaling(false);
          setUpscaleFlowId(null);
        } else if (data.status === 'cancelled') {
          done = true;
          clearInterval(timer);
          addLog('超清任务已停止');
          setUpscaling(false);
          setUpscaleFlowId(null);
          setLivePhase(null);
        }
      } catch {}
    }, 3000);
    upscalePollRef.current = timer;
  };

  useEffect(() => { if (authUser) loadHistory(); }, [authUser]);
  useEffect(() => { setHistoryCache(history); }, [history]);
  useEffect(() => {
    if (!authUser) setShowLogin(true);
  }, [authUser]);

  const [cam, setCam] = useState({
    aspect: '16:9', focal: 35,
    exposure: 100, contrast: 100, saturate: 100, temp: 0,
    sharpen: 0, clarity: 0, vignette: 0, grain: 0,
    flash: false,
  });

  const viewerRef = useRef(null);
  const bgViewerRef = useRef(null);
  const syncRafRef = useRef(null);
  const zoomRef = useRef({ on: false, y0: 0, z0: 35 });
  const lastHfovRef = useRef(focalToHfov(35));

  useEffect(() => {
    const fn = () => { setWinW(window.innerWidth); setWinH(window.innerHeight); };
    window.addEventListener('resize', fn);
    return () => window.removeEventListener('resize', fn);
  }, []);

  // 初始化 Pannellum（单实例，最稳）
  useEffect(() => {
    let timer;
    let tries = 0;
    function tryInit() {
      const el = document.getElementById('pano');
      if (!window.pannellum || !el) {
        if (++tries < 80) timer = setTimeout(tryInit, 120);
        return;
      }
      el.innerHTML = '';
      if (viewerRef.current) { try { viewerRef.current.destroy(); } catch {} }
      viewerRef.current = window.pannellum.viewer('pano', {
        type: 'equirectangular', panorama: imageUrl, autoLoad: true,
        showZoomCtrl: false, showFullscreenCtrl: false, compass: false,
        mouseZoom: true, draggable: true, hfov: focalToHfov(35),
        minHfov: 10, maxHfov: 120, backgroundColor: [0,0,0],
      });
      setReady(true);
    }
    tryInit();
    return () => clearTimeout(timer);
  }, [imageUrl]);

  // 初始化背景 Pannellum（模糊，只跟角度不跟焦距）
  useEffect(() => {
    let timer;
    let tries = 0;
    function tryInit() {
      const el = document.getElementById('pano-bg');
      if (!window.pannellum || !el) {
        if (++tries < 80) timer = setTimeout(tryInit, 120);
        return;
      }
      el.innerHTML = '';
      if (bgViewerRef.current) { try { bgViewerRef.current.destroy(); } catch {} }
      bgViewerRef.current = window.pannellum.viewer('pano-bg', {
        type: 'equirectangular', panorama: imageUrl, autoLoad: true,
        showZoomCtrl: false, showFullscreenCtrl: false, compass: false,
        mouseZoom: false, draggable: false, hfov: 90, backgroundColor: [0,0,0],
      });
    }
    tryInit();
    return () => clearTimeout(timer);
  }, [imageUrl]);

  // 同步前景角度 → 背景 + 监听用户手动缩放反向更新焦距
  useEffect(() => {
    function sync() {
      syncRafRef.current = requestAnimationFrame(sync);
      if (!viewerRef.current || !bgViewerRef.current) return;
      try {
        const yaw = viewerRef.current.getYaw();
        const pitch = viewerRef.current.getPitch();
        bgViewerRef.current.setYaw(yaw, false);
        bgViewerRef.current.setPitch(pitch, false);

        const curHfov = viewerRef.current.getHfov();
        if (Math.abs(curHfov - lastHfovRef.current) > 0.5) {
          lastHfovRef.current = curHfov;
          const newFocal = Math.round(Math.max(18, Math.min(200, 2400 / curHfov)));
          setCam(p => Math.abs(p.focal - newFocal) > 1 ? { ...p, focal: newFocal } : p);
        }
      } catch {}
    }
    sync();
    return () => cancelAnimationFrame(syncRafRef.current);
  }, [ready]);

  // 焦距→hfov 同步（只影响前景，同时更新 lastHfovRef 防止反向误触发）
  useEffect(() => {
    if (viewerRef.current) {
      const hfov = focalToHfov(cam.focal);
      lastHfovRef.current = hfov;
      try { viewerRef.current.setHfov(hfov, false); } catch {}
    }
  }, [cam.focal]);

  const makeId = () => `h_${Date.now()}_${Math.random().toString(36).slice(2,6)}`;

  const handleFileUpload = (e) => {
    if (requireLogin()) return;
    const file = e.target.files?.[0];
    if (!file) return;
    const url = URL.createObjectURL(file);
    const item = { id: makeId(), url, status: 'ready' };
    setImageUrl(url);
    setHistory(prev => [item, ...prev]);
    savePanorama(item);
    e.target.value = '';
  };

  const handleRefImageUpload = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => { setRefImageUrl(ev.target.result); };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const handleUrlLoad = () => {
    if (requireLogin()) return;
    const u = urlInput.trim();
    if (!u) return;
    const item = { id: makeId(), url: u, status: 'ready' };
    setImageUrl(u);
    setHistory(prev => [item, ...prev]);
    savePanorama(item);
    setUrlInput('');
    setShowUrlInput(false);
  };

  const addLog = (msg) => setGenLogs(prev => [...prev, `[${new Date().toLocaleTimeString()}] ${msg}`]);

  const requireLogin = () => {
    if (!authUser) { setShowLogin(true); return true; }
    return false;
  };

  const startGenerate = async () => {
    if (requireLogin()) return;
    const hasRef = !!refImageUrl;
    if (!prompt.trim() && !hasRef) return;
    if (!callbackUrl.trim()) { addLog('错误: 请在调试面板设置 Callback URL (ngrok地址)'); setShowDebug(true); return; }
    setGenerating(true);
    setGenLogs([]);
    seenLogCount.current = 0;
    setLivePhase({ label: '提交生成任务...', startTime: Date.now() });
    const refImg = hasRef ? refImageUrl : null;
    addLog(`开始生成 [${hasRef ? '图生图' : '文生图'}]: "${prompt}"`);
    if (refImg) addLog(`参考图: ${refImg.slice(0, 60)}...`);
    addLog(`Callback: ${callbackUrl}`);
    try {
      const body = { prompt, callback_prefix: callbackUrl };
      if (refImg) body.ref_image = refImg;
      const res = await apiFetch('/api/generate', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (data.ok) {
        setFlowId(data.flow_id);
        addLog(`任务已提交, flow_id: ${data.flow_id}`);
        setLivePhase({ label: '等待 AIGC Step1 回调...', startTime: Date.now() });
        startPolling(data.flow_id);
      } else {
        addLog(`提交失败: ${data.error || '未知错误'}`);
        setGenerating(false);
        setLivePhase(null);
      }
    } catch (e) {
      addLog(`网络错误: ${e.message} — 请确认后端(${API_BASE})已启动`);
      setGenerating(false);
      setLivePhase(null);
    }
  };

  const PHASE_LABELS = {
    step1_waiting: '等待 AIGC Step1 回调...',
    step1_processing: 'Step1 图片处理中...',
    downloading: '下载图片中...',
    submitting_step2: '提交 Step2 补图任务...',
    step2_waiting: '等待 AIGC Step2 补图回调...',
    composing: '最终合成中...',
  };

  const startPolling = (fid) => {
    if (pollRef.current) clearInterval(pollRef.current);
    seenLogCount.current = 0;
    let lastStep = '';
    let done = false;
    pollRef.current = setInterval(async () => {
      if (done) return;
      try {
        const res = await apiFetch(`/api/flow/${fid}`);
        const data = await res.json();
        if (!data.id) return;
        const logs = data.logs || [];
        if (logs.length > seenLogCount.current) {
          const newLogs = logs.slice(seenLogCount.current);
          newLogs.forEach(l => addLog(`[${data.step || data.status}] ${l.msg}`));
          seenLogCount.current = logs.length;
        }
        if (data.step && data.step !== lastStep) {
          lastStep = data.step;
          const label = PHASE_LABELS[data.step];
          if (label) setLivePhase({ label, startTime: Date.now() });
        }
        if (data.status === 'step1_pick' && data.step1_urls?.length > 0) {
          done = true;
          clearInterval(pollRef.current);
          pollRef.current = null;
          addLog(`收到 ${data.step1_urls.length} 张候选图，已加入历史记录（待渲染）`);
          const newItems = data.step1_urls.map(u => ({
            id: makeId(), url: u, status: 'pending',
          }));
          newItems.forEach(item => savePanorama(item));
          setHistory(prev => [...newItems, ...prev]);
          setImageUrl(data.step1_urls[0]);
          setGenerating(false);
          setFlowId(null);
          setLivePhase(null);
        } else if (data.status === 'completed' && data.result_url) {
          done = true;
          clearInterval(pollRef.current);
          pollRef.current = null;
          addLog('生成完成! 加载全景图...');
          setImageUrl(data.result_url);
          const item = { id: makeId(), url: data.result_url, status: 'rendered', finalUrl: data.result_url };
          savePanorama(item);
          setHistory(prev => [item, ...prev]);
          setGenerating(false);
          setFlowId(null);
          setLivePhase(null);
        } else if (data.status === 'failed') {
          done = true;
          clearInterval(pollRef.current);
          pollRef.current = null;
          addLog(`生成失败: ${data.error || '未知'}`);
          setGenerating(false);
          setLivePhase(null);
        } else if (data.status === 'cancelled') {
          done = true;
          clearInterval(pollRef.current);
          pollRef.current = null;
          addLog('生成任务已停止');
          setGenerating(false);
          setFlowId(null);
          setLivePhase(null);
        }
      } catch (e) {
        addLog(`轮询错误: ${e.message}`);
      }
    }, 3000);
  };

  const startRender = async (historyId) => {
    if (requireLogin()) return;
    if (renderPollsRef.current[historyId]) return;
    const item = history.find(h => h.id === historyId);
    if (!item || item.status !== 'pending') return;
    if (!callbackUrl.trim()) { addLog('错误: 请设置 Callback URL'); setShowDebug(true); return; }

    setHistory(prev => prev.map(h => h.id === historyId ? { ...h, status: 'rendering' } : h));
    setLivePhase({ label: '提交修缝渲染...', startTime: Date.now() });
    addLog(`开始渲染: ${item.url.slice(0, 60)}...`);

    try {
      const res = await apiFetch('/api/render', {
        method: 'POST',
        body: JSON.stringify({ image_url: item.url, callback_prefix: callbackUrl }),
      });
      const data = await res.json();
      if (data.ok && data.flow_id) {
        addLog(`渲染任务已提交: ${data.flow_id}`);
        setLivePhase({ label: '下载图片 & 挖洞处理...', startTime: Date.now() });
        setHistory(prev => prev.map(h => h.id === historyId ? { ...h, renderId: data.flow_id } : h));
        startRenderPolling(historyId, data.flow_id);
      } else {
        addLog(`渲染提交失败: ${JSON.stringify(data)}`);
        setHistory(prev => prev.map(h => h.id === historyId ? { ...h, status: 'pending' } : h));
        setLivePhase(null);
      }
    } catch (e) {
      addLog(`渲染请求错误: ${e.message}`);
      setHistory(prev => prev.map(h => h.id === historyId ? { ...h, status: 'pending' } : h));
      setLivePhase(null);
    }
  };

  const startRenderPolling = (historyId, fid) => {
    if (renderPollsRef.current[historyId]) {
      clearInterval(renderPollsRef.current[historyId]);
      delete renderPollsRef.current[historyId];
    }
    let seenLogs = 0;
    let lastStep = '';
    let done = false;
    const timer = setInterval(async () => {
      if (done) return;
      try {
        const res = await apiFetch(`/api/flow/${fid}`);
        const data = await res.json();
        if (!data.id) return;
        const logs = data.logs || [];
        if (logs.length > seenLogs) {
          logs.slice(seenLogs).forEach(l => addLog(`[render] ${l.msg}`));
          seenLogs = logs.length;
        }
        if (data.step && data.step !== lastStep) {
          lastStep = data.step;
          const label = PHASE_LABELS[data.step];
          if (label) setLivePhase({ label, startTime: Date.now() });
        }
        if (data.status === 'completed' && data.result_url) {
          done = true;
          clearInterval(timer);
          delete renderPollsRef.current[historyId];
          addLog('渲染完成!');
          setLivePhase(null);
          setHistory(prev => prev.map(h => h.id === historyId
            ? { ...h, status: 'rendered', finalUrl: data.result_url, renderId: null }
            : h));
          setImageUrl(data.result_url);
          updatePanorama(historyId, { status: 'rendered', final_url: data.result_url });
        } else if (data.status === 'failed') {
          done = true;
          clearInterval(timer);
          delete renderPollsRef.current[historyId];
          addLog(`渲染失败: ${data.error || '未知'}`);
          setLivePhase(null);
          setHistory(prev => prev.map(h => h.id === historyId ? { ...h, status: 'pending', renderId: null } : h));
          updatePanorama(historyId, { status: 'pending' });
        } else if (data.status === 'cancelled') {
          done = true;
          clearInterval(timer);
          delete renderPollsRef.current[historyId];
          addLog('渲染任务已停止');
          setLivePhase(null);
          setHistory(prev => prev.map(h => h.id === historyId ? { ...h, status: 'pending', renderId: null } : h));
          updatePanorama(historyId, { status: 'pending' });
        }
      } catch {}
    }, 3000);
    renderPollsRef.current[historyId] = timer;
  };

  useEffect(() => {
    return () => { Object.values(renderPollsRef.current).forEach(t => clearInterval(t)); };
  }, []);

  useEffect(() => { return () => { if (pollRef.current) clearInterval(pollRef.current); }; }, []);
  useEffect(() => { return () => { if (upscalePollRef.current) clearInterval(upscalePollRef.current); }; }, []);
  useEffect(() => { debugEndRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [genLogs]);

  useEffect(() => {
    if (!livePhase) { setElapsed(0); return; }
    setElapsed(0);
    const t = setInterval(() => {
      setElapsed(Math.round((Date.now() - livePhase.startTime) / 1000));
    }, 1000);
    return () => clearInterval(t);
  }, [livePhase]);

  const isCam = mode === 'camera';
  const hasRunningRender = history.some(h => h.status === 'rendering' && h.renderId);
  const finder = useMemo(() => calcFinder(cam.aspect, winW, winH, isCam), [cam.aspect, winW, winH, isCam]);
  const topReserve = isCam ? 52 : 0;
  const botReserve = isCam ? 120 : 0;
  const availH = winH - topReserve - botReserve;
  const maskT = isCam ? topReserve + (availH - finder.h) / 2 : (winH - finder.h) / 2;
  const maskB = winH - maskT - finder.h;
  const maskL = (winW - finder.w) / 2;

  const switchAspect = () => {
    const list = ['16:9','2.35:1','4:3','1:1','9:16'];
    setCam(p => ({ ...p, aspect: list[(list.indexOf(p.aspect) + 1) % list.length] }));
  };

  // 变焦拖拽（上滑=焦距增大=放大，下滑=焦距减小=广角）
  const zoomDown = e => {
    zoomRef.current = { on: true, y0: e.clientY, z0: cam.focal };
    const move = ev => {
      if (!zoomRef.current.on) return;
      let f = zoomRef.current.z0 - (ev.clientY - zoomRef.current.y0) * 0.8;
      f = Math.max(18, Math.min(200, f));
      setCam(p => ({ ...p, focal: f }));
      if (viewerRef.current) try { viewerRef.current.setHfov(focalToHfov(f), false); } catch {}
    };
    const up = () => {
      zoomRef.current.on = false;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const albumBtnRef = useRef(null);

  const shutter = () => {
    setCam(p => ({ ...p, flash: true }));
    setTimeout(() => setCam(p => ({ ...p, flash: false })), 150);

    setTimeout(() => {
      try {
        const srcCanvas = document.querySelector('#pano canvas');
        if (!srcCanvas) return;
        const dpr = window.devicePixelRatio || 1;
        const sx = maskL * dpr, sy = maskT * dpr;
        const sw = finder.w * dpr, sh = finder.h * dpr;
        const out = document.createElement('canvas');
        out.width = sw; out.height = sh;
        const ctx = out.getContext('2d');

        const cContrast = 100 + cam.clarity * 0.3;
        ctx.filter = [
          `brightness(${cam.exposure}%)`,
          `contrast(${Math.round(cam.contrast * cContrast / 100)}%)`,
          `saturate(${cam.saturate}%)`,
          `hue-rotate(${cam.temp * 0.4}deg)`,
        ].join(' ');
        ctx.drawImage(srcCanvas, sx, sy, sw, sh, 0, 0, sw, sh);

        ctx.filter = 'none';
        if (cam.vignette > 0) {
          const r = Math.max(sw, sh) * 0.7;
          const grad = ctx.createRadialGradient(sw / 2, sh / 2, r * (0.5 - cam.vignette * 0.003), sw / 2, sh / 2, r);
          grad.addColorStop(0, 'transparent');
          grad.addColorStop(1, `rgba(0,0,0,${Math.min(0.85, cam.vignette / 100)})`);
          ctx.fillStyle = grad;
          ctx.fillRect(0, 0, sw, sh);
        }

        const url = out.toDataURL('image/jpeg', 0.92);
        setShots(prev => [url, ...prev]);
        const albumEl = albumBtnRef.current;
        if (albumEl) {
          const rect = albumEl.getBoundingClientRect();
          setShotAnim({ url, targetX: rect.left + rect.width / 2, targetY: rect.top + rect.height / 2 });
          setTimeout(() => setShotAnim(null), 600);
        }
      } catch {}
    }, 60);
  };

  const clarityContrast = 100 + cam.clarity * 0.3;
  const filterCSS = {
    filter: [
      `brightness(${cam.exposure}%)`,
      `contrast(${Math.round(cam.contrast * clarityContrast / 100)}%)`,
      `saturate(${cam.saturate}%)`,
      `hue-rotate(${cam.temp * 0.4}deg)`,
      cam.sharpen > 0 ? `url(#sharpenFilter)` : '',
    ].filter(Boolean).join(' '),
  };

  const sharpenAmt = cam.sharpen / 100;

  return (
    <div className="w-screen h-screen overflow-hidden bg-black text-white select-none">

      {/* SVG 锐化滤镜 */}
      <svg className="absolute w-0 h-0">
        <defs>
          <filter id="sharpenFilter">
            <feConvolveMatrix order="3"
              kernelMatrix={`0 ${-sharpenAmt} 0 ${-sharpenAmt} ${1 + 4 * sharpenAmt} ${-sharpenAmt} 0 ${-sharpenAmt} 0`}
              preserveAlpha="true" />
          </filter>
        </defs>
      </svg>

      {/* ===== 背景全景（模糊层，只跟角度不跟焦距，拍摄模式可见） ===== */}
      <div className="absolute inset-0 z-0" style={{ filter: isCam ? 'blur(8px)' : 'none', transition: 'filter 0.3s', pointerEvents: 'none' }}>
        <div id="pano-bg" className="w-full h-full" />
      </div>

      {/* ===== 前景全景（正常显示，缩放跟随；拍摄模式时裁剪到取景框） ===== */}
      <div className="absolute inset-0" style={{
        ...filterCSS,
        zIndex: 5,
        clipPath: isCam
          ? `inset(${maskT}px ${maskL}px ${maskB}px ${maskL}px)`
          : 'none',
        transition: 'clip-path 0.3s',
      }}>
        <div id="pano" className="w-full h-full" />
        {/* 暗角 */}
        {cam.vignette > 0 && (
          <div className="absolute inset-0 pointer-events-none"
            style={{
              background: `radial-gradient(ellipse at center, transparent ${65 - cam.vignette * 0.3}%, rgba(0,0,0,${cam.vignette / 100}) 100%)`,
            }} />
        )}
        {/* 胶片颗粒 */}
        {cam.grain > 0 && (
          <div className="absolute inset-0 pointer-events-none mix-blend-overlay"
            style={{
              opacity: cam.grain / 150,
              backgroundImage: `url("data:image/svg+xml,%3Csvg viewBox='0 0 256 256' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='4' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E")`,
              backgroundSize: '128px 128px',
            }} />
        )}
      </div>

      {/* ===== 拍摄模式遮罩 ===== */}
      {isCam && (
        <div className="absolute inset-0 z-10 pointer-events-none">
          {/* 上下左右四块遮罩 */}
          <div className="absolute top-0 left-0 right-0 bg-black/20" style={{ height: maskT }} />
          <div className="absolute bottom-0 left-0 right-0 bg-black/20" style={{ height: maskB }} />
          <div className="absolute left-0 bg-black/20" style={{ top: maskT, height: finder.h, width: maskL }} />
          <div className="absolute right-0 bg-black/20" style={{ top: maskT, height: finder.h, width: maskL }} />

          {/* 取景框外框 — 悬浮效果 */}
          <div className="absolute rounded-sm border-2 border-white/50"
            style={{
              top: maskT, left: maskL, width: finder.w, height: finder.h,
              boxShadow: '0 0 0 3px rgba(0,0,0,0.6), 0 8px 32px rgba(0,0,0,0.7), 0 0 60px rgba(0,0,0,0.4), inset 0 0 0 1px rgba(255,255,255,0.1)',
            }}>
            {showGrid && (
              <div className="w-full h-full grid grid-cols-3 grid-rows-3 opacity-25">
                {[...Array(9)].map((_, i) => <div key={i} className="border border-white/30" />)}
              </div>
            )}
            <div className="absolute top-3 left-4 right-4 text-[12px] font-mono text-yellow-400/90 flex justify-between"
              style={{ textShadow: '0 1px 4px rgba(0,0,0,0.9), 0 0 8px rgba(0,0,0,0.5)' }}>
              <span>ISO 800 · F2.8 · {Math.round(cam.focal)}mm</span>
              <span>{cam.aspect} · REC</span>
            </div>
            <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-4 h-4 opacity-40">
              <div className="absolute top-1/2 w-full h-px bg-yellow-400" />
              <div className="absolute left-1/2 h-full w-px bg-yellow-400" />
            </div>
          </div>

          {cam.flash && <div className="absolute inset-0 bg-white z-50" />}
        </div>
      )}

      {/* ===== 拍摄模式控件 ===== */}
      {isCam && (
        <>
          {/* 顶部参数调节栏（固定在屏幕顶部，不跟取景框位置走） */}
          <div className="absolute top-2 left-1/2 -translate-x-1/2 z-40 pointer-events-auto flex flex-col gap-1 px-5 py-2 rounded-xl"
            style={{
              background: 'rgba(0,0,0,0.55)', backdropFilter: 'blur(10px)',
              border: '1px solid rgba(255,255,255,0.1)',
              boxShadow: '0 4px 16px rgba(0,0,0,0.3)',
            }}>
            <div className="flex items-center gap-5">
              <HSlider label="曝光" value={cam.exposure} min={50} max={150} onChange={v => setCam(p => ({...p, exposure: v}))} />
              <HSlider label="对比" value={cam.contrast} min={50} max={150} onChange={v => setCam(p => ({...p, contrast: v}))} />
              <HSlider label="饱和" value={cam.saturate} min={0} max={200} onChange={v => setCam(p => ({...p, saturate: v}))} />
              <HSlider label="色温" value={cam.temp} min={-50} max={50} onChange={v => setCam(p => ({...p, temp: v}))} />
            </div>
            <div className="flex items-center gap-5">
              <HSlider label="锐化" value={cam.sharpen} min={0} max={100} onChange={v => setCam(p => ({...p, sharpen: v}))} />
              <HSlider label="清晰" value={cam.clarity} min={0} max={100} onChange={v => setCam(p => ({...p, clarity: v}))} />
              <HSlider label="暗角" value={cam.vignette} min={0} max={100} onChange={v => setCam(p => ({...p, vignette: v}))} />
              <HSlider label="颗粒" value={cam.grain} min={0} max={100} onChange={v => setCam(p => ({...p, grain: v}))} />
            </div>
            {/* 预设 + 恢复默认 */}
            <div className="flex items-center gap-1.5 pt-0.5 border-t border-white/5">
              <button onClick={() => setCam(p => ({ ...p, ...DEFAULT_CAM_PARAMS }))}
                className="flex items-center gap-1 px-2 py-0.5 rounded text-[10px] text-zinc-400 hover:text-white hover:bg-white/10 transition-colors border border-white/5">
                <RotateCcw className="w-3 h-3" /> 重置
              </button>
              <div className="w-px h-4 bg-white/10 mx-1" />
              {FILTER_PRESETS.map(p => {
                const active = Object.keys(DEFAULT_CAM_PARAMS).every(k => Math.abs((cam[k] || 0) - p[k]) < 3);
                return (
                  <button key={p.name} onClick={() => setCam(prev => ({ ...prev, exposure: p.exposure, contrast: p.contrast, saturate: p.saturate, temp: p.temp, sharpen: p.sharpen, clarity: p.clarity, vignette: p.vignette, grain: p.grain }))}
                    className={clsx('px-2 py-0.5 rounded text-[10px] transition-all',
                      active ? 'bg-amber-500/25 text-amber-300 border border-amber-500/40' : 'text-zinc-500 hover:text-zinc-200 hover:bg-white/10 border border-transparent')}>
                    {p.name}
                  </button>
                );
              })}
            </div>
          </div>

          {/* 取景器右侧 — 变焦拨轮 + 预设 */}
          <div className="absolute z-40 pointer-events-auto flex flex-col items-center gap-1"
            style={{ left: maskL + finder.w + 16, top: '50%', transform: 'translateY(-50%)' }}>
            <ZoomWheel focal={cam.focal} onDown={zoomDown} />
            <div className="flex flex-col gap-1 mt-2">
              {FOCAL_PRESETS.map(f => (
                <button key={f} onClick={() => {
                  setCam(p => ({ ...p, focal: f }));
                  if (viewerRef.current) try { viewerRef.current.setHfov(focalToHfov(f), false); } catch {}
                }}
                  className={clsx('px-3 py-1 rounded-md text-[11px] font-mono transition-all',
                    Math.abs(cam.focal - f) < 3
                      ? 'bg-amber-500/30 text-amber-300 border border-amber-500/40'
                      : 'bg-black/50 text-zinc-400 border border-white/10 hover:bg-white/10')}>
                  {f}mm
                </button>
              ))}
            </div>
          </div>

          {/* 底部控制栏 — 快门绝对居中，左右按钮独立定位 */}
          {/* 快门（屏幕正中） */}
          <button onClick={shutter}
            className="absolute z-40 pointer-events-auto w-[76px] h-[76px] rounded-full border-[6px] border-zinc-700 active:scale-90 transition-transform"
            style={{
              left: '50%', bottom: 28, transform: 'translateX(-50%)',
              background: 'radial-gradient(circle at 35% 35%, #ffffff, #e8e8e8 40%, #c0c0c0 80%, #a0a0a0)',
              boxShadow: '0 4px 16px rgba(0,0,0,0.5), inset 0 2px 4px rgba(255,255,255,0.5), 0 0 0 2px rgba(0,0,0,0.3)',
            }}>
            <div className="w-full h-full rounded-full flex items-center justify-center">
              <div className="w-[52px] h-[52px] rounded-full"
                style={{ border: '2px solid rgba(180,180,180,0.6)', background: 'radial-gradient(circle at 40% 40%, rgba(255,255,255,0.2), transparent)' }} />
            </div>
          </button>
          {/* 快门左侧：画幅 + 网格 */}
          <div className="absolute z-40 pointer-events-auto flex gap-2 items-center"
            style={{ bottom: 44, right: 'calc(50% + 56px)' }}>
            <button onClick={switchAspect} className="h-11 px-5 rounded-full bg-black/60 border border-white/15 text-[13px] font-mono hover:bg-white/10 transition-colors"
              style={{ textShadow: '0 1px 3px rgba(0,0,0,0.8)' }}>
              {cam.aspect}
            </button>
            <button onClick={() => setShowGrid(v => !v)} className={clsx('h-11 w-11 rounded-full border flex items-center justify-center', showGrid ? 'bg-yellow-500/20 border-yellow-500/40 text-yellow-300' : 'bg-black/60 border-white/15 text-zinc-400')}>
              <Grid className="w-5 h-5" />
            </button>
          </div>
          {/* 快门右侧：相册入口 */}
          <button ref={albumBtnRef} onClick={() => setAlbumOpen(v => !v)}
            className="absolute z-40 pointer-events-auto w-16 h-16 rounded-xl border-2 border-white/25 overflow-hidden bg-black/50 hover:border-white/50 transition-all flex items-center justify-center"
            style={{ bottom: 36, left: 'calc(50% + 56px)', boxShadow: '0 4px 12px rgba(0,0,0,0.4)' }}>
            {shots.length > 0 ? (
              <>
                <img src={shots[0]} className="w-full h-full object-cover" />
                <span className="absolute bottom-0.5 right-1 text-[10px] font-mono bg-black/80 px-1.5 rounded-sm text-white"
                  style={{ textShadow: '0 1px 2px rgba(0,0,0,1)' }}>{shots.length}</span>
              </>
            ) : (
              <Image className="w-6 h-6 text-zinc-500" />
            )}
          </button>

          {/* 退出 */}
          <button onClick={() => setMode('generate')}
            className="absolute top-14 left-6 z-40 px-5 py-2.5 rounded-lg text-sm bg-black/55 border border-white/15 hover:bg-red-500 hover:border-red-500 pointer-events-auto transition-colors"
            style={{ textShadow: '0 1px 3px rgba(0,0,0,0.8)' }}>
            退出拍摄
          </button>

          {/* 快门动效 — 截图飞入相册 */}
          {shotAnim && (
            <div className="absolute z-[60] pointer-events-none rounded-lg overflow-hidden border border-white/30 shadow-2xl"
              style={{
                width: 120, height: 80,
                left: winW / 2 - 60, top: winH / 2 - 40,
                animation: 'shotFly 0.5s ease-in-out forwards',
                '--tx': `${shotAnim.targetX - winW / 2}px`,
                '--ty': `${shotAnim.targetY - winH / 2}px`,
              }}>
              <img src={shotAnim.url} className="w-full h-full object-cover" />
            </div>
          )}

          {/* 右侧相册抽屉 */}
          <div className={clsx('absolute top-0 right-0 bottom-0 z-50 pointer-events-auto transition-transform duration-300',
            albumOpen ? 'translate-x-0' : 'translate-x-full')}>
            <div className="h-full w-64 bg-black/85 backdrop-blur-md border-l border-white/10 flex flex-col">
              <div className="flex items-center justify-between px-4 py-3 border-b border-white/10">
                <span className="text-sm font-bold text-zinc-200">拍摄相册 ({shots.length})</span>
                <button onClick={() => setAlbumOpen(false)} className="p-1 hover:bg-white/10 rounded"><X className="w-4 h-4" /></button>
              </div>
              <div className="flex-1 overflow-y-auto p-2 space-y-2">
                {shots.length === 0 && <div className="text-center text-zinc-600 text-sm pt-8">还没有拍摄</div>}
                {shots.map((src, i) => (
                  <button key={i} onClick={() => setPreview({ src, index: i })}
                    className="block w-full rounded-lg overflow-hidden border border-white/10 hover:border-indigo-500 transition-all">
                    <img src={src} className="w-full aspect-video object-cover" />
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* 大图预览 */}
          {preview && (
            <div className="absolute inset-0 z-[70] bg-black/90 flex flex-col items-center justify-center pointer-events-auto"
              onClick={() => setPreview(null)}>
              <div className="relative max-w-[85vw] max-h-[75vh]" onClick={e => e.stopPropagation()}>
                <img src={preview.src} className="max-w-full max-h-[75vh] rounded-lg shadow-2xl" />
                <button onClick={() => setPreview(null)}
                  className="absolute -top-3 -right-3 w-8 h-8 rounded-full bg-black/80 border border-white/20 flex items-center justify-center hover:bg-red-500 transition-colors">
                  <X className="w-4 h-4" />
                </button>
              </div>
              <div className="flex items-center gap-3 mt-5" onClick={e => e.stopPropagation()}>
                <button
                  disabled={upscaling}
                  onClick={() => startUpscale(preview.src, 'fast', upscaleScale)}
                  className={clsx('h-10 px-4 rounded-xl text-white text-xs font-bold flex items-center gap-2 shadow-lg transition-colors', upscaling ? 'bg-zinc-700 cursor-wait' : 'bg-indigo-600 hover:bg-indigo-500')}>
                  <Zap className="w-4 h-4" /> 快速超清
                </button>
                <div className="flex items-center gap-1">
                  {[1, 2, 3, 4].map(s => (
                    <button key={s} onClick={() => setUpscaleScale(s)}
                      className={clsx('w-7 h-7 rounded-md text-[10px] font-bold transition-all', upscaleScale === s ? 'bg-indigo-600 text-white' : 'bg-white/10 text-zinc-400 hover:text-white')}>
                      {s}x
                    </button>
                  ))}
                </div>
                <button
                  disabled={upscaling}
                  onClick={() => startUpscale(preview.src, 'banana2', 1)}
                  className={clsx('h-10 px-4 rounded-xl text-white text-xs font-bold flex items-center gap-2 shadow-lg transition-colors', upscaling ? 'bg-zinc-700 cursor-wait' : 'bg-emerald-600 hover:bg-emerald-500')}>
                  <Zap className="w-4 h-4" /> Banana 2 超清
                </button>
                <button onClick={() => {
                    const a = document.createElement('a');
                    a.href = preview.src;
                    a.download = `shot-${preview.index + 1}.jpg`;
                    a.click();
                  }}
                  className="h-10 px-4 rounded-xl bg-white/10 hover:bg-white/20 border border-white/15 text-white text-xs font-bold flex items-center gap-2 shadow-lg transition-colors">
                  <Download className="w-4 h-4" /> 下载原图
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {/* Loading 提示（不阻塞操作） */}
      {historyLoading && (
        <div className="absolute top-4 left-1/2 -translate-x-1/2 z-[80] px-3 py-2 rounded-xl bg-black/70 border border-white/10 backdrop-blur-sm flex items-center gap-2 pointer-events-none">
          <Loader2 className="w-4 h-4 text-indigo-400 animate-spin" />
          <span className="text-zinc-300 text-xs font-medium">历史加载中...</span>
        </div>
      )}

      {/* ===== 普通模式 UI ===== */}
      {!isCam && (
        <>
          {/* 顶部遮罩 */}
          <div className="absolute top-0 left-0 right-0 h-24 bg-gradient-to-b from-black/80 to-transparent pointer-events-none z-10" />

          {/* Logo + 用户 */}
          <div className="absolute top-6 left-6 z-20 flex items-center gap-3">
            <div className="w-10 h-10 bg-indigo-600 rounded-xl flex items-center justify-center shadow-lg">
              <Sparkles className="w-6 h-6" />
            </div>
            <div>
              <h1 className="font-bold text-lg leading-none">IMA Pano</h1>
              <span className="text-[10px] text-zinc-400 font-mono uppercase tracking-wider">Pro Studio v2.0</span>
            </div>
            <div className="w-px h-8 bg-white/10 mx-1" />
            {authUser ? (
              <div className="flex items-center gap-2">
                <span className="text-[12px] text-zinc-400">{authUser.username}</span>
                {isAdmin && (
                  <button onClick={() => setShowAdmin(v => !v)}
                    className={clsx('px-2 py-1 rounded-md text-[10px] font-bold transition-all',
                      showAdmin ? 'bg-amber-500/20 text-amber-300 border border-amber-500/30' : 'text-zinc-500 hover:text-zinc-300 hover:bg-white/10 border border-transparent')}>
                    邀请
                  </button>
                )}
                <button onClick={handleLogout} className="p-1.5 rounded-lg hover:bg-white/10 transition-colors" title="退出登录">
                  <LogOut className="w-3.5 h-3.5 text-zinc-500" />
                </button>
              </div>
            ) : (
              <button onClick={() => setShowLogin(true)}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/5 border border-white/10 hover:bg-white/10 transition-colors text-[12px] text-zinc-300">
                <User className="w-3.5 h-3.5" /> 登录
              </button>
            )}
          </div>

          {/* 登录/注册弹窗 */}
          {showLogin && (
            <div className="absolute inset-0 z-[80] flex items-center justify-center bg-black/70 backdrop-blur-sm" onClick={() => setShowLogin(false)}>
              <div className="w-80 bg-zinc-900 border border-white/10 rounded-2xl shadow-2xl p-6" onClick={e => e.stopPropagation()}>
                <div className="flex items-center justify-between mb-5">
                  <h2 className="text-lg font-bold">{loginMode === 'register' ? '注册账号' : '登录'}</h2>
                  <button onClick={() => setShowLogin(false)} className="p-1 hover:bg-white/10 rounded"><X className="w-4 h-4" /></button>
                </div>
                <div className="space-y-3">
                  <input value={loginUsername} onChange={e => setLoginUsername(e.target.value)}
                    placeholder="用户名"
                    className="w-full h-10 bg-black/50 border border-white/10 rounded-lg px-3 text-sm text-zinc-200 focus:outline-none focus:border-indigo-500/50 placeholder:text-zinc-600" />
                  <input type="password" value={loginPassword} onChange={e => setLoginPassword(e.target.value)}
                    onKeyDown={e => e.key === 'Enter' && loginMode === 'login' && handleAuth()}
                    placeholder="密码"
                    className="w-full h-10 bg-black/50 border border-white/10 rounded-lg px-3 text-sm text-zinc-200 focus:outline-none focus:border-indigo-500/50 placeholder:text-zinc-600" />
                  {loginMode === 'register' && (
                    <input value={loginInviteCode} onChange={e => setLoginInviteCode(e.target.value.toUpperCase())}
                      onKeyDown={e => e.key === 'Enter' && handleAuth()}
                      placeholder="邀请码（6位）"
                      maxLength={6}
                      className="w-full h-10 bg-black/50 border border-amber-500/20 rounded-lg px-3 text-sm text-amber-300 tracking-[0.3em] text-center font-mono focus:outline-none focus:border-amber-500/50 placeholder:text-zinc-600 placeholder:tracking-normal" />
                  )}
                  {loginError && <div className={clsx('text-xs', loginError.includes('成功') ? 'text-green-400' : 'text-red-400')}>{loginError}</div>}
                  <button onClick={handleAuth} disabled={loginLoading}
                    className="w-full h-10 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-sm transition-colors disabled:opacity-50">
                    {loginLoading ? '处理中...' : loginMode === 'register' ? '注册' : '登录'}
                  </button>
                  <div className="text-center text-[12px] text-zinc-500">
                    {loginMode === 'login' ? (
                      <>没有账号？ <button onClick={() => { setLoginMode('register'); setLoginError(''); }} className="text-indigo-400 hover:underline">注册</button></>
                    ) : (
                      <>已有账号？ <button onClick={() => { setLoginMode('login'); setLoginError(''); }} className="text-indigo-400 hover:underline">登录</button></>
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* 邀请码生成面板 */}
          {showAdmin && isAdmin && (
            <div className="absolute top-16 left-6 z-[75] w-72 bg-zinc-900/95 backdrop-blur-md border border-white/10 rounded-xl shadow-2xl">
              <div className="flex items-center justify-between px-4 py-3 border-b border-white/10">
                <span className="text-sm font-bold text-amber-300">生成邀请码</span>
                <button onClick={() => setShowAdmin(false)} className="p-1 hover:bg-white/10 rounded"><X className="w-4 h-4" /></button>
              </div>
              <div className="p-4 space-y-3">
                <input type="password" value={invitePassword} onChange={e => setInvitePassword(e.target.value)}
                  onKeyDown={e => e.key === 'Enter' && generateInvite()}
                  placeholder="管理密码"
                  className="w-full h-9 bg-black/50 border border-white/10 rounded-lg px-3 text-sm text-zinc-200 focus:outline-none focus:border-amber-500/50 placeholder:text-zinc-600" />
                {inviteError && <div className="text-red-400 text-xs">{inviteError}</div>}
                <button onClick={generateInvite} disabled={inviteLoading || !invitePassword}
                  className="w-full h-9 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-bold text-sm transition-colors disabled:opacity-50">
                  {inviteLoading ? '生成中...' : '生成邀请码'}
                </button>
                {inviteCode && (
                  <div className="mt-2 p-3 bg-black/60 border border-amber-500/30 rounded-lg text-center">
                    <div className="text-[10px] text-zinc-500 mb-1">邀请码（5分钟有效）</div>
                    <div className="text-2xl font-mono font-bold tracking-[0.3em] text-amber-300 select-all">{inviteCode}</div>
                    <button onClick={() => { navigator.clipboard.writeText(inviteCode); }}
                      className="mt-2 px-3 py-1 rounded bg-white/10 hover:bg-white/20 text-[11px] text-zinc-300 transition-colors">
                      复制
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* 右侧历史记录 */}
          <div className={clsx('absolute right-4 top-24 bottom-24 z-20 transition-all duration-300',
            historyCollapsed ? 'w-0 opacity-0 pointer-events-none' : 'w-52')}>
            <div className="h-full bg-black/50 backdrop-blur-sm border border-white/10 rounded-xl flex flex-col overflow-hidden">
              <div className="flex items-center justify-between px-2 pt-2 pb-1">
                <div className="flex bg-white/5 rounded-lg p-0.5 gap-0.5">
                  {[['rendered', '已渲染'], ['pending', '待渲染']].map(([key, label]) => {
                    const count = history.filter(h => key === 'pending' ? (h.status === 'pending' || h.status === 'rendering') : (h.status === 'rendered' || h.status === 'ready')).length;
                    return (
                      <button key={key} onClick={() => setHistoryTab(key)}
                        className={clsx('px-2 py-1 rounded-md text-[10px] font-bold transition-all',
                          historyTab === key ? (key === 'pending' ? 'bg-amber-500/20 text-amber-300' : 'bg-green-500/20 text-green-300') : 'text-zinc-500 hover:text-zinc-300')}>
                        {label}{count > 0 && <span className="ml-1 opacity-60">{count}</span>}
                      </button>
                    );
                  })}
                </div>
                <button onClick={() => setHistoryCollapsed(true)} className="p-0.5 hover:bg-white/10 rounded" title="收起">
                  <ChevronRight className="w-3.5 h-3.5 text-zinc-500" />
                </button>
              </div>
              <div className="flex-1 overflow-y-auto p-2 pt-1">
                {history.filter(h => historyTab === 'pending' ? (h.status === 'pending' || h.status === 'rendering') : (h.status === 'rendered' || h.status === 'ready')).map(item => {
                  const displayUrl = item.finalUrl || item.url;
                  const isActive = imageUrl === displayUrl || imageUrl === item.url;
                  return (
                    <div key={item.id} className={clsx('group relative mb-2 rounded-lg overflow-hidden border-2 transition-all cursor-pointer',
                      isActive ? 'border-indigo-500' : 'border-white/10 opacity-70 hover:opacity-100')}
                      onClick={() => setImageUrl(displayUrl)}>
                      <img src={item.url} className="w-full aspect-[2/1] object-cover" />
                      {item.status === 'pending' && confirmRenderId !== item.id && (
                        <div className="absolute bottom-1 right-1 z-[1]"
                          onClick={(e) => { e.stopPropagation(); setConfirmRenderId(item.id); }}>
                          <div className="bg-amber-500/90 text-black text-[10px] font-bold px-2 py-0.5 rounded-full cursor-pointer hover:bg-amber-400 transition-colors shadow">待渲染</div>
                        </div>
                      )}
                      {item.status === 'pending' && confirmRenderId === item.id && (
                        <div className="absolute inset-0 z-[1] flex flex-col items-center justify-center bg-black/70 gap-1.5"
                          onClick={(e) => e.stopPropagation()}>
                          <div className="text-[10px] text-white/90 font-bold">确认开始渲染？</div>
                          <div className="flex gap-2">
                            <button onClick={(e) => { e.stopPropagation(); startRender(item.id); setConfirmRenderId(null); }}
                              className="px-3 py-1 rounded-md bg-amber-500 hover:bg-amber-400 text-black text-[10px] font-bold transition-colors">
                              渲染
                            </button>
                            <button onClick={(e) => { e.stopPropagation(); setConfirmRenderId(null); }}
                              className="px-3 py-1 rounded-md bg-white/10 hover:bg-white/20 text-white text-[10px] transition-colors">
                              取消
                            </button>
                          </div>
                        </div>
                      )}
                      {item.status === 'rendering' && (
                        <div className="absolute inset-0 z-[1] flex items-center justify-center bg-black/40">
                          <div className="flex flex-col items-center gap-1.5">
                            <div className="bg-blue-500/90 text-white text-[10px] font-bold px-2 py-0.5 rounded-full animate-pulse">渲染中...</div>
                            <button
                              onClick={(e) => { e.stopPropagation(); stopRenderTask(item.id); }}
                              className="px-2 py-0.5 rounded-md bg-red-600/85 hover:bg-red-500 text-white text-[10px] font-bold transition-colors">
                              停止
                            </button>
                          </div>
                        </div>
                      )}
                      <button onClick={(e) => { e.stopPropagation(); e.preventDefault(); deleteHistoryItem(item.id); }}
                        className="absolute top-1 left-1 z-[2] w-5 h-5 rounded-full bg-black/70 hover:bg-red-600 text-white/60 hover:text-white flex items-center justify-center opacity-0 group-hover:opacity-100 transition-all"
                        title="删除">
                        <X className="w-3 h-3" />
                      </button>
                    </div>
                  );
                })}
                {history.filter(h => historyTab === 'pending' ? (h.status === 'pending' || h.status === 'rendering') : (h.status === 'rendered' || h.status === 'ready')).length === 0 && (
                  <div className="text-center text-zinc-600 text-[11px] py-6 space-y-2">
                    <div>{historyError || (historyTab === 'pending' ? '暂无待渲染项目' : '暂无已渲染项目')}</div>
                    {authUser && (
                      <button
                        onClick={loadHistory}
                        className="px-2 py-1 rounded-md bg-white/5 hover:bg-white/10 text-zinc-400 hover:text-zinc-200 border border-white/10">
                        重新加载
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
          {/* 历史记录展开按钮（收起时显示） */}
          {historyCollapsed && (
            <button onClick={() => setHistoryCollapsed(false)}
              className="absolute right-3 top-1/2 -translate-y-1/2 z-20 p-2 rounded-l-lg bg-black/60 border border-white/10 border-r-0 hover:bg-white/10 transition-colors"
              title="展开历史">
              <ChevronLeft className="w-4 h-4 text-zinc-400" />
            </button>
          )}

          {/* 右下角按钮组（调试 + 清屏），位置固定 */}
          <div className="absolute bottom-6 right-4 z-30 flex flex-col items-end gap-2">
            {/* 调试日志面板（在按钮上方展开） */}
            {showDebug && (
              <div className="w-[500px] max-h-[320px] bg-[#0a0a0a]/95 backdrop-blur-md border border-white/10 rounded-xl shadow-2xl flex flex-col pointer-events-auto mb-1">
                <div className="flex items-center justify-between px-3 py-2 border-b border-white/10">
                  <span className="text-[11px] font-mono text-green-400">AI Engine Debug Console</span>
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => navigator.clipboard?.writeText(genLogs.join('\n'))}
                      className="px-2 py-0.5 rounded text-[10px] text-zinc-300 hover:bg-white/10 border border-white/10"
                      title="复制日志">
                      复制
                    </button>
                    <button onClick={() => setShowDebug(false)} className="p-0.5 hover:bg-white/10 rounded"><X className="w-3 h-3" /></button>
                  </div>
                </div>
                <div className="px-3 py-2 border-b border-white/10 flex items-center gap-2">
                  <span className="text-[10px] text-zinc-500 shrink-0">Callback:</span>
                  <input value={callbackUrl} onChange={e => setCallbackUrl(e.target.value)}
                    placeholder="https://xxxx.ngrok-free.app"
                    className="flex-1 bg-black/50 border border-white/10 rounded px-2 py-1 text-[11px] font-mono text-zinc-200 focus:outline-none focus:border-green-500/50 placeholder:text-zinc-600" />
                </div>
                <div className="flex-1 overflow-y-auto p-2 font-mono text-[10px] leading-relaxed text-zinc-400 space-y-0.5 select-text">
                  {genLogs.length === 0 && <div className="text-zinc-600">等待任务...</div>}
                  {genLogs.map((l, i) => <div key={i} className={clsx('whitespace-pre-wrap break-all', l.includes('错误') || l.includes('失败') || l.includes('异常') ? 'text-red-400' : l.includes('完成') || l.includes('成功') ? 'text-green-400' : l.includes('等待') ? 'text-yellow-400' : '')}>{l}</div>)}
                  <div ref={debugEndRef} />
                </div>
                {livePhase && (
                  <div className="px-3 py-2 border-t border-white/10 flex items-center gap-2">
                    <div className="w-2 h-2 rounded-full bg-green-400 animate-pulse shrink-0" />
                    <span className="text-[11px] text-green-400 font-medium flex-1">{livePhase.label}</span>
                    <span className="text-[12px] font-mono text-amber-400 font-bold tabular-nums">
                      {Math.floor(elapsed / 60) > 0 ? `${Math.floor(elapsed / 60)}m ` : ''}{elapsed % 60}s
                    </span>
                  </div>
                )}
              </div>
            )}
            {/* 按钮：调试(左) + 清屏(右) */}
            <div className="flex items-center gap-2">
              {(generating || upscaling || hasRunningRender) && (
                <button
                  onClick={stopAnyTask}
                  className="px-3 py-2 rounded-lg bg-red-600/80 hover:bg-red-500 border border-red-400/30 text-white text-[11px] font-bold transition-colors"
                  title="停止当前任务">
                  停止任务
                </button>
              )}
              <button onClick={() => setShowDebug(v => !v)}
                className={clsx('p-2 rounded-lg border hover:bg-white/10 transition-colors',
                  showDebug ? 'bg-green-500/15 border-green-500/30' : 'bg-black/50 border-white/10')}
                title="调试日志">
                <Terminal className={clsx('w-4 h-4', showDebug ? 'text-green-400' : 'text-zinc-400')} />
              </button>
              <button onClick={() => {
                  const allHidden = historyCollapsed && toolbarCollapsed;
                  if (allHidden) { setHistoryCollapsed(false); setToolbarCollapsed(false); }
                  else { setHistoryCollapsed(true); setToolbarCollapsed(true); setShowDebug(false); }
                }}
                className="p-2 rounded-lg bg-black/50 border border-white/10 hover:bg-white/10 transition-colors group"
                title={historyCollapsed && toolbarCollapsed ? '显示全部' : '清屏 (全部收起)'}>
                <Maximize className="w-4 h-4 text-zinc-400 group-hover:text-white transition-colors" />
              </button>
            </div>
          </div>

          {/* 底部工具栏 */}
          <div className={clsx('absolute bottom-6 left-1/2 -translate-x-1/2 z-20 transition-all duration-300',
            toolbarCollapsed ? 'translate-y-[calc(100%+24px)]' : 'translate-y-0')}>
            <div className="bg-black/80 backdrop-blur-xl border border-white/10 rounded-2xl shadow-2xl p-1 flex flex-col gap-4 min-w-[620px] max-w-[800px]">
              {/* Tab 切换 + 上传/URL + 收起 */}
              <div className="flex items-center justify-between px-2 mt-2">
                <div className="flex items-center gap-1 p-1 bg-white/5 rounded-xl">
                  <TabBtn icon={<Sparkles className="w-4 h-4" />} label="AI创作" active={mode === 'generate'} onClick={() => setMode('generate')} />
                  <TabBtn icon={<Zap className="w-4 h-4" />} label="超清增强" active={mode === 'upscale'} onClick={() => setMode('upscale')} />
                  <TabBtn icon={<Camera className="w-4 h-4" />} label="拍摄模式" active={mode === 'camera'} onClick={() => setMode('camera')} />
                </div>
                <div className="flex items-center gap-1.5">
                  <input ref={fileInputRef} type="file" accept="image/*" className="hidden" onChange={handleFileUpload} />
                  <button onClick={() => fileInputRef.current?.click()}
                    className="px-3 py-1.5 rounded-lg flex items-center gap-1.5 text-[11px] font-bold text-zinc-400 hover:text-white hover:bg-white/10 border border-white/5 transition-all">
                    <Upload className="w-3.5 h-3.5" /> 上传
                  </button>
                  <button onClick={() => setShowUrlInput(v => !v)}
                    className={clsx('px-3 py-1.5 rounded-lg flex items-center gap-1.5 text-[11px] font-bold border transition-all',
                      showUrlInput ? 'text-indigo-300 bg-indigo-500/15 border-indigo-500/30' : 'text-zinc-400 hover:text-white hover:bg-white/10 border-white/5')}>
                    <Link className="w-3.5 h-3.5" /> URL
                  </button>
                  <div className="w-px h-5 bg-white/10" />
                  <button onClick={() => setToolbarCollapsed(true)}
                    className="p-1.5 rounded-lg text-zinc-500 hover:text-zinc-300 hover:bg-white/10 transition-colors"
                    title="收起工具栏">
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
              {/* URL 输入行 */}
              {showUrlInput && (
                <div className="flex items-center gap-2 px-4 pt-2">
                  <input value={urlInput} onChange={e => setUrlInput(e.target.value)}
                    onKeyDown={e => e.key === 'Enter' && handleUrlLoad()}
                    placeholder="粘贴全景图URL..."
                    className="flex-1 h-9 bg-black/40 border border-white/10 rounded-lg px-3 text-sm text-zinc-200 focus:outline-none focus:border-indigo-500/50 placeholder:text-zinc-600 font-mono" />
                  <button onClick={handleUrlLoad}
                    className="h-9 px-4 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold shrink-0 transition-colors">
                    加载
                  </button>
                </div>
              )}
              {/* 内容区 */}
              <div className="px-4 pb-4">
                {mode === 'generate' && (
                  <div className="flex gap-3 items-stretch h-24">
                    {/* 参考图（上传即为图生图，不上传即为文生图） */}
                    <div className="shrink-0 w-24 relative">
                      <input ref={refImageInputRef} type="file" accept="image/*" className="hidden" onChange={handleRefImageUpload} />
                      <button onClick={() => refImageInputRef.current?.click()}
                        className={clsx('w-full h-full rounded-xl border-2 border-dashed flex flex-col items-center justify-center gap-1 bg-black/30 transition-all overflow-hidden group',
                          refImageUrl ? 'border-indigo-500/40' : 'border-white/15 hover:border-indigo-500/50')}>
                        {refImageUrl ? (
                          <img src={refImageUrl} className="w-full h-full object-cover" />
                        ) : (
                          <>
                            <ImagePlus className="w-5 h-5 text-zinc-500 group-hover:text-indigo-400" />
                            <span className="text-[9px] text-zinc-500 group-hover:text-zinc-300">参考图</span>
                            <span className="text-[8px] text-zinc-600">(可选)</span>
                          </>
                        )}
                      </button>
                      {refImageUrl && (
                        <button onClick={(e) => { e.stopPropagation(); setRefImageUrl(''); }}
                          className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-black/80 border border-white/20 flex items-center justify-center hover:bg-red-500 hover:border-red-500 transition-colors z-10">
                          <X className="w-3 h-3 text-zinc-400 hover:text-white" />
                        </button>
                      )}
                    </div>
                    <div className="flex-1 relative">
                      <textarea value={prompt} onChange={e => setPrompt(e.target.value)}
                        placeholder={refImageUrl ? '描述参考图的变换方向 (可选)...' : '描述你想生成的360全景世界...'}
                        className="w-full h-full bg-black/40 border border-white/10 rounded-xl p-3 text-sm focus:outline-none focus:border-indigo-500/50 resize-none placeholder:text-zinc-600" />
                      {refImageUrl && (
                        <span className="absolute top-2 right-2 text-[9px] bg-indigo-500/20 text-indigo-300 px-1.5 py-0.5 rounded-full border border-indigo-500/30">图生图</span>
                      )}
                    </div>
                    <div className="w-24 shrink-0 flex flex-col gap-2">
                      <button onClick={startGenerate} disabled={generating}
                        className={clsx('flex-1 rounded-xl font-bold text-sm shadow-lg flex flex-col items-center justify-center gap-1 transition-all',
                          generating
                            ? 'bg-zinc-700 text-zinc-400 cursor-wait animate-pulse'
                            : 'bg-white text-black hover:bg-indigo-400 hover:text-white hover:scale-105 active:scale-95')}>
                        <Sparkles className={clsx('w-6 h-6', generating && 'animate-spin')} />
                        <span>{generating ? '生成中...' : '开始生成'}</span>
                      </button>
                      {generating && (
                        <button
                          onClick={stopGenerateTask}
                          className="h-8 rounded-lg bg-red-600/80 hover:bg-red-500 text-white text-[11px] font-bold transition-colors">
                          停止
                        </button>
                      )}
                    </div>
                  </div>
                )}
                {mode === 'upscale' && (
                  <div className="flex items-center gap-6 py-4 px-2">
                    <div className="flex items-center gap-2 bg-zinc-800/80 rounded-lg p-1">
                      <button onClick={() => setUpscaleMode('fast')}
                        className={clsx('px-3 py-1.5 rounded-md text-xs font-bold transition-all', upscaleMode === 'fast' ? 'bg-indigo-600 text-white shadow' : 'text-zinc-400 hover:text-white')}>
                        快速超清
                      </button>
                      <button onClick={() => setUpscaleMode('banana2')}
                        className={clsx('px-3 py-1.5 rounded-md text-xs font-bold transition-all', upscaleMode === 'banana2' ? 'bg-indigo-600 text-white shadow' : 'text-zinc-400 hover:text-white')}>
                        Banana 2 超清
                      </button>
                    </div>
                    <div className="flex-1 space-y-1">
                      {upscaleMode === 'fast' ? (
                        <>
                          <h3 className="text-sm font-bold text-zinc-200">快速超清 <span className="text-zinc-500 font-normal text-xs">super_resolution_v2</span></h3>
                          <p className="text-xs text-zinc-400">高速放大，保留细节，支持多种倍率</p>
                        </>
                      ) : (
                        <>
                          <h3 className="text-sm font-bold text-zinc-200">Banana 2 超清 <span className="text-zinc-500 font-normal text-xs">gemini-3.1-flash-image</span></h3>
                          <p className="text-xs text-zinc-400">AI 重绘增强 + 修复不合理内容，输出 4K</p>
                        </>
                      )}
                    </div>
                    {upscaleMode === 'fast' && (
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs text-zinc-400">倍率</span>
                        {[1, 2, 3, 4].map(s => (
                          <button key={s} onClick={() => setUpscaleScale(s)}
                            className={clsx('w-8 h-8 rounded-lg text-xs font-bold transition-all', upscaleScale === s ? 'bg-indigo-600 text-white shadow' : 'bg-zinc-800 text-zinc-400 hover:text-white')}>
                            {s}x
                          </button>
                        ))}
                      </div>
                    )}
                    <div className="h-10 w-px bg-white/10" />
                    <button
                      disabled={upscaling || !imageUrl}
                      onClick={() => startUpscale(imageUrl, upscaleMode, upscaleScale)}
                      className={clsx('h-10 px-5 rounded-xl text-white font-bold text-sm shadow-lg flex items-center gap-2 transition-colors',
                        upscaling ? 'bg-zinc-700 cursor-wait' : 'bg-indigo-600 hover:bg-indigo-500')}>
                      <Zap className="w-4 h-4" /> {upscaling ? '处理中...' : '立即增强'}
                    </button>
                    {upscaling && (
                      <button
                        onClick={stopUpscaleTask}
                        className="h-10 px-4 rounded-xl bg-red-600/80 hover:bg-red-500 text-white font-bold text-xs shadow-lg transition-colors">
                        停止
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
          {/* 工具栏展开按钮（收起时显示） */}
          {toolbarCollapsed && (
            <button onClick={() => setToolbarCollapsed(false)}
              className="absolute bottom-3 left-1/2 -translate-x-1/2 z-20 px-4 py-2 rounded-t-xl bg-black/60 border border-white/10 border-b-0 hover:bg-white/10 transition-colors flex items-center gap-2"
              title="展开工具栏">
              <ChevronRight className="w-3.5 h-3.5 text-zinc-400 -rotate-90" />
              <span className="text-[11px] text-zinc-400">工具栏</span>
            </button>
          )}
        </>
      )}

    </div>
  );
}

function TabBtn({ icon, label, active, onClick }) {
  return (
    <button onClick={onClick} className={clsx('px-4 py-2 rounded-lg flex items-center gap-2 text-xs font-bold transition-all',
      active ? 'bg-zinc-800 text-white shadow-lg' : 'text-zinc-500 hover:text-zinc-300 hover:bg-white/5')}>
      {icon}{label}
    </button>
  );
}
