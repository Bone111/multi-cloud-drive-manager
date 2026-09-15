// 取别名是必须的：DOM 里也有个 `MouseEvent`，直接叫 MouseEvent 会把下面
// `addEventListener("mousedown", (event: MouseEvent) => …)` 的类型悄悄换掉。
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import {
  AlertTriangle, Check, ExternalLink, Info, Link2, LoaderCircle, LogIn, Plus, RefreshCw, ShieldAlert,
  ShieldCheck, Store, Trash2,
} from "lucide-react";
import type {
  ProviderId, ShareRecord, XgjConsign, XgjLoginInput, XgjProduct, XgjStatus, XgjSyncConfig,
} from "../electron/types";
import { Button, EmptyState, IconButton, Metric, StatusPill, type Tone } from "./ui";
import {
  XGJ_DEFAULT_CONFIG, addSourceToTemplate, describeXgjPick, nextSourceKey, nextSourceLabel,
  planXgjSync, removeSourceFromTemplate, xgjPlanBlockReason, xgjTemplateKeys, type XgjDiffLine,
} from "./xgjTemplate";
import { formatDateTime } from "./format";
import { providerFor, providerList } from "./providerMeta";

/**
 * 「闲管家同步」视图。
 * ---------------------------------------------------------------------------
 * 这个页面回答一个问题：**"我 7 天一轮换的分享链接，怎么自动进到闲管家商品的发货附言里"**。
 * 链路是四步，页面上按这个顺序自上而下排：
 *
 *   1. 读分享记录（复用「我的分享」那一份，来源是各网盘官方接口）
 *   2. 按模板渲染附言（`{baidu}` / `{quark}` 这些占位符由来源规则填）
 *   3. 与闲管家现在存着的附言逐行比对，只挑出真的变了的商品
 *   4. 写入（只动勾选的商品，等值不动 —— 幂等，见 `src/xgjTemplate.ts`）
 *
 * 两个"必须让用户看见"的点，都做成了显眼的提示而不是藏在日志里：
 *   - 某个来源没取到链接（`missing`）→ 渲染结果里那段会变成空白，**必须拦住写入**；
 *   - 闲管家的安全校验拦截（`blocked`）→ 这不是登录问题，重新登录一百次也没用。
 */

/** 连接状态 → 界面上的胶囊。文案与颜色都从这里取，别在 JSX 里现写。 */
const STATE_PILL: Record<XgjStatus["state"], { label: string; tone: Tone }> = {
  unknown: { label: "未检测", tone: "idle" },
  "logged-out": { label: "未登录", tone: "warn" },
  ready: { label: "已连接", tone: "ok" },
  blocked: { label: "被安全校验拦截", tone: "danger" },
};

/**
 * 闲管家登录面板。
 *
 * 为什么不是"打开一个窗口"：闲管家的登录页跑在**一张无头页面上**（桌面端与 Docker 端
 * 都是 `electron/pwWindow.ts` 那套 facade），`BrowserWindow.show()` 骗不了任何人 ——
 * 没有屏幕可以显示它。所以窗口本身被搬进了这个面板：
 *
 *   - 右栏是**二维码的自然像素**（无损 + 静默区），手机扫的就是这一张；
 *   - 左栏是整页画面，**可以点**（坐标换算回视口 CSS 像素发给主进程走可信输入），
 *     需要密码/验证码登录时就在这儿切标签、填表单。
 *
 * ⚠️ 两栏不能合并：把二维码塞进整页截图里会让它缩到扫不上的尺寸，而拿截图裁剪出来的
 * 二维码**必然**扫不上（重采样把二值边缘洇成灰阶，补白边也救不回来）。
 */
function XgjLoginPanel({
  qr, page, viewport, expired, onClose, onInput, onRefresh,
}: {
  qr: string;
  page: string;
  viewport: { width: number; height: number } | null;
  expired: boolean;
  onClose: () => void;
  onInput: (input: XgjLoginInput) => void;
  onRefresh: () => void;
}) {
  const [text, setText] = useState("");
  const pageRef = useRef<HTMLImageElement | null>(null);

  const clickPage = (event: ReactMouseEvent<HTMLImageElement>) => {
    const image = pageRef.current;
    if (!image || !viewport) return;
    const rect = image.getBoundingClientRect();
    // 画面是等比缩放显示的，点击坐标必须**换算回视口 CSS 像素**再发出去；
    // 直接发鼠标坐标，画面一被 CSS 缩小就会点偏（差一个缩放比）。
    onInput({
      type: "click",
      x: Math.round(((event.clientX - rect.left) / rect.width) * viewport.width),
      y: Math.round(((event.clientY - rect.top) / rect.height) * viewport.height),
    });
  };

  const sendText = () => {
    if (!text) return;
    onInput({ type: "type", text });
    setText("");
  };

  return (
    <div className="xgj-login">
      <div className="xgj-login-head">
        <strong>闲管家登录</strong>
        <span>
          用手机微信扫右边二维码即可；也可以直接点左边画面，切到「密码登录 / 验证码登录」
          并填表单。二维码失效会自动补刷。
        </span>
        <Button variant="ghost" onClick={onClose}>收起</Button>
      </div>

      <div className="xgj-login-body">
        <div className="xgj-login-pane">
          <div className="xgj-login-pane-title">
            登录窗口画面
            <div className="xgj-login-pane-actions">
              <IconButton label="刷新画面" onClick={onRefresh}><RefreshCw size={14} /></IconButton>
            </div>
          </div>
          {page ? (
            <img
              ref={pageRef}
              className="xgj-login-page"
              src={page}
              alt="闲管家登录窗口"
              onClick={clickPage}
            />
          ) : (
            <div className="xgj-login-placeholder"><LoaderCircle className="spin" size={18} />正在打开登录窗口…</div>
          )}
          <div className="xgj-login-type">
            <input
              value={text}
              placeholder="要给画面里的输入框发文字就在这里打，然后点「发送」"
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") { event.preventDefault(); sendText(); }
              }}
            />
            <Button variant="secondary" onClick={sendText} disabled={!text}>发送</Button>
            <Button variant="ghost" onClick={() => onInput({ type: "key", key: "Tab" })}>Tab</Button>
            <Button variant="ghost" onClick={() => onInput({ type: "key", key: "Enter" })}>回车</Button>
            <Button variant="ghost" onClick={() => onInput({ type: "key", key: "Backspace" })}>退格</Button>
            <Button
              variant="ghost"
              onClick={() => { onInput({ type: "key", key: "Control+a" }); onInput({ type: "key", key: "Backspace" }); }}
            >
              清空
            </Button>
          </div>
        </div>

        <div className="xgj-login-pane xgj-login-qr-pane">
          <div className="xgj-login-pane-title">微信扫码登录</div>
          {qr ? (
            <>
              {/* 这一张是二维码元素的**自然像素**，别再套任何滤镜/模糊。 */}
              <img className="xgj-login-qr" src={qr} alt="闲管家登录二维码" />
              <p className={`xgj-login-qr-hint${expired ? " is-expired" : ""}`}>
                {expired ? "二维码已失效，已自动补刷 —— 请重新扫描" : "打开微信「扫一扫」，扫描上图并在手机上确认"}
              </p>
            </>
          ) : (
            <div className="xgj-login-placeholder"><LoaderCircle className="spin" size={18} />正在获取二维码…</div>
          )}
        </div>
      </div>
    </div>
  );
}

export function XgjSyncView({
  records, recordsLoading, refreshRecords, setNotice,
}: {
  /** 「我的分享」那份记录，直接复用，不再单独去各网盘拉一遍。 */
  records: ShareRecord[];
  recordsLoading: boolean;
  refreshRecords: () => Promise<void>;
  setNotice: (message: string, options?: { kind?: "success" | "info" | "warn" | "error" }) => void;
}) {
  const [status, setStatus] = useState<XgjStatus>({ state: "unknown", message: "正在检测闲管家的登录状态…" });
  const [config, setConfig] = useState<XgjSyncConfig>(XGJ_DEFAULT_CONFIG);
  const [configLoaded, setConfigLoaded] = useState(false);
  const [consigns, setConsigns] = useState<XgjConsign[]>([]);
  /**
   * 「销售中」的商品（正在卖的那一栏，含**还没配过发货设置**的）。
   *
   * 为什么要单独存一份：它和 `consigns` 的语义不同 —— `consigns` 是"能写的目标"，
   * 这一份是"正在卖的商品全貌"，其中 `consignId === 0` 的那些恰恰是最要被看见的
   * （买家付款后不会自动发货）。混在一起会让用户以为"没设置发货"的商品不存在。
   */
  const [products, setProducts] = useState<XgjProduct[]>([]);
  /** 销售中列表单独读失败时的原因 —— 它不该把已读到的发货设置一起判死，所以分开记。 */
  const [productsError, setProductsError] = useState<string | undefined>(undefined);
  const [reading, setReading] = useState(false);
  const [applying, setApplying] = useState(false);
  /**
   * 「销售中商品」栏里勾上的、要补配发货设置的商品（productId）。
   *
   * 没设置发货的商品没有 consign_id，`postscript/save` 写不进去；所以写入时先自动以
   * 闲管家里**当前已配置**的那套发货设置为来源走「复制 / 粘贴设置」（用户不用挑
   * 模板商品——"我现在的设置"就是来源），复制出 consign_id 后立刻把上方
   * 发货附言模板渲染出来的附言写进去。
   *
   * ⚠️ 这份勾选**必须和左栏的勾选一起算进底部「写入闲管家」**：两栏各挂一个写入按钮时，
   * 用户勾了右栏商品、底部按钮却写着"还没有勾选要同步的商品"且是灰的 —— 他的结论就是
   * "工具不给我写"（2026-09-15 用户截图反馈）。整个页面只留一个写入入口。
   */
  const [copyPicked, setCopyPicked] = useState<number[]>([]);
  /** 展开看 diff 的商品（按 productId 记，一次只开一个，避免整页被 diff 撑爆）。 */
  const [openDiff, setOpenDiff] = useState<number | null>(null);
  /** 「添加来源」的网盘选择面板开着没有。 */
  const [addOpen, setAddOpen] = useState(false);
  const [result, setResult] = useState<{ written: number; failed: Array<{ title: string; message: string }> } | null>(null);
  /** 登录面板开着没有。点「登录闲管家」打开，登录成功或用户收起时关掉。 */
  const [loginOpen, setLoginOpen] = useState(false);
  /** 二维码的**自然像素**图（只有它能扫）。 */
  const [loginQr, setLoginQr] = useState("");
  /** 登录窗口的整页画面（只用来"看"和定位点击，拿它扫不出来）。 */
  const [loginPage, setLoginPage] = useState("");
  /** 整页画面对应的视口尺寸 —— 点击坐标按它换算，缺了就不能点。 */
  const [loginViewport, setLoginViewport] = useState<{ width: number; height: number } | null>(null);
  const [loginExpired, setLoginExpired] = useState(false);

  const saveTimer = useRef<number | undefined>(undefined);
  const addRef = useRef<HTMLDivElement | null>(null);
  // 防抖保存要读到"最新那份"，否则 500ms 内的连续改动会被先落盘的旧值盖掉。
  const configRef = useRef(config);
  configRef.current = config;

  /* ------------------------------------------------------------ 配置读写 */

  /**
   * 改配置：本地立即生效（界面不等磁盘），落盘防抖 500ms。
   *
   * 勾选商品走 `immediate` —— 它直接决定"这次要不要往外部系统写文本"，
   * 用户点完复选框立刻关掉窗口时，防抖窗口里的那次保存会丢。
   */
  const persist = useCallback((next: XgjSyncConfig, immediate = false) => {
    setConfig(next);
    configRef.current = next;
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    const flush = () => { void window.cloudBridge?.xgj.saveConfig(configRef.current).catch(() => undefined); };
    if (immediate) flush();
    else saveTimer.current = window.setTimeout(flush, 500);
  }, []);

  useEffect(() => {
    void (async () => {
      const bridge = window.cloudBridge;
      if (!bridge) return;
      const [next, saved] = await Promise.all([
        bridge.xgj.status().catch(() => null),
        bridge.xgj.readConfig().catch(() => null),
      ]);
      if (next) setStatus(next);
      // 磁盘上没存过就用默认配置（默认值只有 `src/xgjTemplate.ts` 一份，不在主进程里再编一遍）。
      if (saved) setConfig(saved);
      setConfigLoaded(true);
    })();
    return () => { if (saveTimer.current) window.clearTimeout(saveTimer.current); };
  }, []);

  // 主进程里的状态会自己变（登录窗口扫码成功、读接口发现被拦截），订阅它。
  useEffect(() => {
    const off = window.cloudBridge?.xgj.onStatusChanged((next) => setStatus(next));
    return () => off?.();
  }, []);

  /**
   * 登录窗口的画面。
   *
   * 这一步才是"登录窗口打得开"的实质 —— 窗口本身是一张无头页面，画面只能靠推过来。
   * 用 `?.` 调用：桥接层可能还是旧版本（桌面端装的是上一次构建的 preload）。
   */
  useEffect(() => {
    const subscribe = window.cloudBridge?.xgj.onLoginFrame;
    if (!subscribe) return;
    const off = subscribe((frame) => {
      if (!frame) return;
      setLoginOpen(true);
      if (frame.kind === "qr") {
        // 失效补刷时会带一张仍可显示的旧图 + expired 标记，这里不能把图清掉。
        if (frame.image) setLoginQr(frame.image);
        setLoginExpired(Boolean(frame.expired));
        return;
      }
      setLoginPage(frame.image);
      if (frame.width && frame.height) setLoginViewport({ width: frame.width, height: frame.height });
    });
    return () => off();
  }, []);

  // 登录成功后画面就没有意义了，把面板收掉（主进程那侧同时会隐藏窗口）。
  useEffect(() => {
    if (status.state === "ready") setLoginOpen(false);
  }, [status.state]);

  // 网盘选择面板：点面板外面就收起来。不用遮罩层，免得挡住底下的规则列表。
  useEffect(() => {
    if (!addOpen) return;
    const close = (event: MouseEvent) => {
      if (addRef.current && event.target instanceof Node && !addRef.current.contains(event.target)) setAddOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [addOpen]);

  // 首次进入时把分享记录拉起来：这个页面上每一个结论都建立在它上面，
  // 空着进来会让"还没读"看起来像"没取到"。只跑一次，后续刷新交给按钮。
  useEffect(() => {
    if (!records.length && !recordsLoading) void refreshRecords();
  }, []);

  /* ---------------------------------------------------------------- 计划 */

  const plan = useMemo(
    () => planXgjSync({ config, records, consigns }),
    [config, records, consigns],
  );
  /**
   * 分享记录是「我的分享」那一份，用户可能一次都没读过。
   *
   * 没读过时**不能**把 `plan.missing` 当成结论报出去 —— 那会把"还没读"说成"没有这个分享"，
   * 用户会去网盘里白找一圈。所以这一层单独分出来，凡是跟"取没取到链接"有关的显示都先看它。
   */
  const recordsReady = records.length > 0;
  /**
   * 这次点「写入闲管家」一共要动几个商品：
   *   · 左栏（已配过「买家付款后发货」）里真的变了的；
   *   · 右栏勾上的（未设置发货，写入时要先复制一份设置，但用户眼里同样是"一个要写的商品"）。
   *
   * 两边合起来数，是因为用户的心智模型只有一个「挑商品 → 写入」。分开数就会出现
   * "右栏勾了、底部还写 0 个"这种自相矛盾的界面（2026-09-15 踩到）。
   */
  const pendingWrites = plan.changedTargets.length + copyPicked.length;
  const blockReason = !recordsReady && !recordsLoading
    ? "还没有读取分享记录，先点「刷新分享记录」"
    // 右栏勾了商品时，"左栏没勾选 / 左栏都已是最新"都不该拦 —— 那两条说的只是左栏。
    // 但模板为空、占位符没取到链接这类**内容**问题照旧要拦（写出去的就是坏附言）。
    : copyPicked.length && plan.rendered.trim() && !plan.missing.length
      ? null
      : xgjPlanBlockReason(plan);
  /**
   * 底部按钮上方那句"这次会干什么"。要把右栏那部分单独说出来：
   * 那些商品会先被**复制一份发货设置**（不只改附言），跟左栏的纯改附言不是一回事。
   */
  const writeSummary = (() => {
    const bits: string[] = [];
    if (plan.changedTargets.length) bits.push(`更新 ${plan.changedTargets.length} 个商品的发货附言`);
    if (copyPicked.length) {
      bits.push(`给 ${copyPicked.length} 个未设置发货的商品先复制当前发货设置、再写入附言`);
    }
    if (!bits.length) return "";
    const skipped = plan.targets.length - plan.changedTargets.length;
    return `将${bits.join("，并")}${skipped > 0 ? `（另有 ${skipped} 个的附言已是最新，会跳过）` : ""}`;
  })();
  const templateKeys = useMemo(() => xgjTemplateKeys(config.template), [config.template]);
  const pickedIds = useMemo(() => new Set(config.productIds), [config.productIds]);
  // 勾了但这次读回来的列表里没有的商品：可能是商品被删了，也可能是还没点「读取发货设置」。
  const orphanPicked = useMemo(
    () => config.productIds.filter((id) => !consigns.some((item) => item.productId === id)),
    [config.productIds, consigns],
  );

  /**
   * 销售中列表的显示顺序：**还没设置发货的排最前面**。
   *
   * 这一栏存在的意义就是把问题商品顶到眼睛底下 —— 按接口原序排的话，
   * 用户得自己在几十条里挑出哪几条是"没设置发货"的。
   */
  const onSaleSorted = useMemo(
    () => [...products].sort((a, b) => (a.consignId ? 1 : 0) - (b.consignId ? 1 : 0)),
    [products],
  );
  /** 在售但没配过发货设置的条数 —— 面板标题上要报这个数。 */
  const onSaleUnset = useMemo(() => products.filter((item) => !item.consignId).length, [products]);

  /* ---------------------------------------------------------------- 动作 */

  const connect = async () => {
    // 先把面板打开并清空旧画面：重新登录时上一轮的二维码必须立刻消失，
    // 否则用户会对着一个已经作废的码扫半天。
    setLoginOpen(true);
    setLoginQr("");
    setLoginPage("");
    setLoginExpired(false);
    const next = await window.cloudBridge?.xgj.openLogin();
    if (next) setStatus(next);
    setNotice("登录面板已打开：用微信扫一扫二维码，或直接在窗口画面里操作", { kind: "info" });
  };

  /** 手动要一帧登录窗口画面（「刷新画面」按钮，以及每次远程操作之后）。 */
  const refreshLoginFrame = useCallback(async () => {
    const frame = await window.cloudBridge?.xgj.loginFrame().catch(() => null);
    if (!frame?.image) return;
    setLoginPage(frame.image);
    if (frame.width && frame.height) setLoginViewport({ width: frame.width, height: frame.height });
  }, []);

  /**
   * 把面板上的操作发给登录窗口，并立刻补一帧画面。
   *
   * 补帧是必要的：后台每 3 个心跳（约 6 秒）才推一帧，用户点一下要等 6 秒才看到反应，
   * 那看起来就跟"点了没反应"一模一样。补帧只多付一次截图（实测 150~220ms）。
   */
  const loginInput = useCallback(async (input: XgjLoginInput) => {
    await window.cloudBridge?.xgj.sendLoginInput(input).catch(() => false);
    await refreshLoginFrame();
  }, [refreshLoginFrame]);

  const logout = async () => {
    if (!window.confirm("确定退出闲管家登录吗？本机保存的闲管家登录态会被清除（不影响四家网盘的账号）。")) return;
    const next = await window.cloudBridge?.xgj.logout();
    if (next) setStatus(next);
    setConsigns([]);
    setProducts([]);
    setProductsError(undefined);
    setCopyPicked([]);
    setResult(null);
    setNotice("已退出闲管家登录");
  };

  const readConsigns = async () => {
    setReading(true);
    setResult(null);
    try {
      const next = await window.cloudBridge?.xgj.readConsigns();
      if (!next) return;
      setStatus(next.status);
      if (!next.ok) {
        setNotice(next.message, { kind: next.status.state === "blocked" ? "error" : "warn" });
        return;
      }
      setConsigns(next.consigns);
      // 老版本的桥接层（上一次构建留下的 preload）不返回 products，这里兜住空值。
      const onSale = next.products || [];
      setProducts(onSale);
      setProductsError(next.productsError);
      setNotice(
        next.productsError
          ? `已读到 ${next.consigns.length} 条发货设置；销售中列表没读到：${next.productsError}`
          : `已读到 ${next.consigns.length} 条发货设置${onSale.length ? `、${onSale.length} 个在售商品` : ""}`,
        { kind: next.productsError ? "warn" : "success" },
      );
    } finally {
      setReading(false);
    }
  };

  /** 销售中栏：勾选/取消一个要补配发货设置的商品。 */
  const toggleCopyPick = (productId: number) => {
    setCopyPicked((prev) => prev.includes(productId)
      ? prev.filter((id) => id !== productId)
      : [...prev, productId]);
  };

  /**
   * **唯一的写入入口**（底部那个「写入闲管家」）。一次把两边都办完：
   *
   *   1. 右栏勾上的「未设置发货」商品 → 先按闲管家里当前已配置的发货设置复制一份
   *      （`POST /v1/kami/consign/copy`，后端拿到新 consign_id 后紧接着把附言写进去），
   *      买家付款后才会自动发货；
   *   2. 左栏勾选的、附言真的变了的商品 → 逐条 `postscript/save`。
   *
   * 顺序不能反：复制出来的那条设置自带一份来源商品的旧附言，先复制、再写附言，
   * 两条路径最终都落到同一份模板文本上。
   *
   * ⚠️ 这两件事原来是两个按钮（销售中栏里还挂着一个「写入发货附言模板」）。用户勾了
   * 右栏的商品，视线落在页面底部那个大按钮上，看到的却是灰按钮 + "还没有勾选要同步的
   * 商品" —— 他的结论就是"为什么不给我写入"（2026-09-15 用户截图）。现在只留这一个
   * 入口，勾哪一栏都算数。
   */
  const writeAll = async () => {
    if (blockReason || applying || !pendingWrites) return;
    setApplying(true);
    setResult(null);
    try {
      const bits: string[] = [];
      /** 真正写成附言的商品数（左栏 + 右栏）。 */
      let written = 0;
      const failed: { title: string; message: string }[] = [];

      // 1) 右栏：补发货设置 + 写附言。后端在同一次调用里做完两件事 —— 分两次的话，
      //    "设置建好了但附言没写上"会留一个中间态，用户以为整件事成功了。
      if (copyPicked.length) {
        const outcome = await window.cloudBridge?.xgj.copyConsign(copyPicked, plan.rendered).catch(() => null);
        if (outcome) {
          setStatus(outcome.status);
          const applied = outcome.written.filter((item) => item.postscriptApplied);
          const bare = outcome.written.length - applied.length;
          written += applied.length;
          if (outcome.written.length) bits.push(`${outcome.written.length} 个商品已配好发货设置`);
          if (bare > 0) bits.push(`其中 ${bare} 个的附言没写上，再点一次「写入闲管家」即可补上`);
          if (outcome.skipped.length) {
            bits.push(`${outcome.skipped.length} 个跳过（${outcome.skipped.map((item) => item.reason).join("；")}）`);
          }
          for (const item of outcome.failures) {
            failed.push({ title: item.title || `#${item.productId}`, message: item.message });
          }
          // 配好了 / 被跳过的都不再挂在校选里：重读之后它们就是左栏的正式成员，
          // 留着会让下一次点写入又复制一遍。写失败的留着，方便用户直接重试。
          const retry = new Set(outcome.failures.map((item) => item.productId));
          setCopyPicked((prev) => prev.filter((id) => retry.has(id)));
        }
      }

      // 2) 左栏：附言真的变了的，逐条写。
      if (plan.changedTargets.length) {
        const items = plan.changedTargets.map((target) => ({
          consignId: target.consignId,
          productId: target.productId,
          title: target.title,
          postscript: target.next,
        }));
        const outcome = await window.cloudBridge?.xgj.applyPostscript(items);
        if (outcome) {
          setStatus(outcome.status);
          written += outcome.written.length;
          for (const item of outcome.failures) {
            failed.push({ title: item.title || `#${item.productId}`, message: item.message });
          }
        }
      }

      setResult({ written, failed });

      // 写完之后把闲管家那一份重新读一遍：一是让界面上的"当前附言"变成真的当前值，
      // 二是顺手证明这次写入确实落到了对方系统里（而不是只拿到一个 200）。
      // 右栏刚配好的商品也会带着 consign_id 出现在左栏。
      const after = await window.cloudBridge?.xgj.readConsigns().catch(() => null);
      if (after?.ok) {
        setConsigns(after.consigns);
        setProducts(after.products || []);
        setProductsError(after.productsError);
        setStatus(after.status);
      }

      bits.unshift(failed.length
        ? `${written} 个商品已更新，${failed.length} 个失败`
        : `${written} 个商品的发货附言已更新`);
      setNotice(bits.join("；"), { kind: failed.length ? "warn" : "success" });
    } finally {
      setApplying(false);
    }
  };

  const toggleProduct = (productId: number) => {
    const next = pickedIds.has(productId)
      ? config.productIds.filter((id) => id !== productId)
      : [...config.productIds, productId];
    persist({ ...config, productIds: next }, true);
  };

  const setRule = (index: number, patch: Partial<XgjSyncConfig["sources"][number]>) => {
    persist({ ...config, sources: config.sources.map((rule, i) => (i === index ? { ...rule, ...patch } : rule)) });
  };

  /**
   * 删掉一条来源 —— **模板里引用它的那一行也一起删掉**。
   *
   * 只删规则不动模板的话，`{quark}` 就成了取不到值的占位符，渲染出来是「夸克：  提取码：」，
   * 一条没有链接的链接行发给买家，比少一行更像故障；而且用户还得自己回模板里找出那一行删掉。
   * 删的是用户手写的文本，所以先确认一次（可逆：再加回来就行）。
   */
  const removeRule = (index: number) => {
    const rule = config.sources[index];
    if (!rule) return;
    const referenced = xgjTemplateKeys(config.template)
      .some((key) => key === rule.key || key === `${rule.key}_pwd`);
    const name = rule.label || rule.key;
    if (!window.confirm(referenced
      ? `删除「${name}」这条来源？发货附言模板里引用它的那一行也会一起删掉。`
      : `删除「${name}」这条来源？`)) return;
    persist({
      ...config,
      sources: config.sources.filter((_, i) => i !== index),
      template: removeSourceFromTemplate(config.template, rule.key),
    }, true);
  };

  /**
   * 加一条来源 —— 同时往模板里插一行。
   *
   * 键名按网盘取（百度 `baidu`、阿里 `aliyun`、夸克 `quark`、移动云盘 `caiyun`），
   * 被占了就加序号；模板里插的那一行用的就是同一个键名，插完即可用。
   */
  const addRule = (providerId: ProviderId) => {
    const key = nextSourceKey(providerId, config.sources);
    const label = nextSourceLabel(providerId, config.sources);
    const rule = { key, label, providerId, keyword: "" };
    persist({
      ...config,
      sources: [...config.sources, rule],
      template: addSourceToTemplate(config.template, rule),
    }, true);
  };

  const statePill = STATE_PILL[status.state];
  const ready = status.state === "ready";

  return (
    <section className="view">
      <header className="view-head">
        <div>
          <span className="eyebrow">外部工具</span>
          <h1>闲管家同步</h1>
          <p>{status.message}</p>
        </div>
        <div className="view-head-actions">
          <Button
            variant="secondary"
            icon={<ExternalLink size={15} />}
            onClick={() => void window.cloudBridge?.openExternal("https://www.goofish.pro/kam/send/consign-setting/list")}
          >
            打开闲管家
          </Button>
          {ready ? (
            <>
              <Button
                variant="secondary"
                icon={<LogIn size={15} />}
                onClick={() => void logout()}
              >
                退出闲管家
              </Button>
              <Button
                variant="primary"
                icon={reading ? <LoaderCircle className="spin" size={15} /> : <RefreshCw size={15} />}
                disabled={reading || applying}
                onClick={() => void readConsigns()}
              >
                {reading ? "读取中" : "读取发货设置"}
              </Button>
            </>
          ) : (
            <Button variant="primary" icon={<LogIn size={15} />} onClick={() => void connect()}>
              登录闲管家
            </Button>
          )}
        </div>
      </header>

      {/* 连接状态：三种"没连上"的原因必须分开说，尤其是 blocked —— 它不是登录问题。 */}
      <div className="xgj-status">
        <StatusPill tone={statePill.tone} label={statePill.label} />
        <span className="xgj-status-text">{status.message}</span>
        {status.lastReadAt && <span className="xgj-status-time">最近读取 {formatDateTime(status.lastReadAt)}</span>}
      </div>

      {status.state === "blocked" && (
        <div className="alert alert-warn">
          <ShieldAlert size={16} />
          <div>
            <strong>闲管家的安全校验拒绝了请求，这不是登录失效</strong>
            <span>
              闲管家的签名模块识别出了非普通浏览器环境，重新登录不会解决。请先确认本机没有把云桥的
              Chromium 当成自动化工具拦下（安全软件 / 代理 / 企业策略），然后重试。
            </span>
          </div>
        </div>
      )}

      {status.state === "logged-out" && (
        <div className="alert">
          <Info size={16} />
          <div>
            <strong>还没有登录闲管家</strong>
            <span>点右上角「登录闲管家」，页面里会展开一个登录面板：微信扫码，或直接在面板的窗口画面里用密码/验证码登录。登录态存在云桥自己的目录里，与四家网盘互不影响。</span>
          </div>
        </div>
      )}

      {loginOpen && (
        <XgjLoginPanel
          qr={loginQr}
          page={loginPage}
          viewport={loginViewport}
          expired={loginExpired}
          onClose={() => setLoginOpen(false)}
          onInput={(input) => void loginInput(input)}
          onRefresh={() => void refreshLoginFrame()}
        />
      )}

      <div className="metric-row">
        <Metric label="条发货设置" value={consigns.length} tone="brand" icon={<Store size={15} />} />
        <Metric label="已勾选商品" value={config.productIds.length} tone={config.productIds.length ? "ok" : "idle"} icon={<Check size={15} />} />
        <Metric label="本次有变化" value={plan.changedTargets.length} tone={plan.changedTargets.length ? "warn" : "idle"} icon={<RefreshCw size={15} />} />
        <Metric
          label="取到链接的来源"
          value={recordsReady ? `${plan.picks.filter((pick) => pick.record?.url).length}/${plan.picks.length}` : "—"}
          tone={!recordsReady ? "idle" : plan.missing.length ? "danger" : "ok"}
          icon={<Link2 size={15} />}
        />
      </div>

      {/* ---------------------------------------------------- 1. 附言模板 */}
      <div className="panel">
        <div className="panel-head">
          <div>
            <strong>发货附言模板</strong>
            <span>{"{key}"} 是链接、{"{key}_pwd"} 是提取码，按下面的来源规则填</span>
          </div>
        </div>
        <div className="xgj-template">
          <textarea
            className="xgj-textarea"
            spellCheck={false}
            rows={9}
            value={config.template}
            onChange={(event) => persist({ ...config, template: event.target.value })}
            placeholder="在这里写发货附言，用 {baidu} 这样的占位符引用分享链接"
          />
          <div className="xgj-keys">
            {templateKeys.length ? templateKeys.map((key) => {
              const base = key.endsWith("_pwd") ? key.slice(0, -"_pwd".length) : key;
              const missing = recordsReady && plan.missing.includes(base);
              const stale = recordsReady && plan.stale.includes(base);
              const title = !recordsReady ? "还没有读取分享记录"
                : missing ? "这次没取到分享链接"
                  : stale ? "命中的分享已不是「分享中」" : "已取到值";
              return (
                <span key={key} className={`xgj-key ${missing ? "is-missing" : stale ? "is-stale" : ""}`} title={title}>
                  {`{${key}}`}
                </span>
              );
            }) : <span className="muted">模板里还没有占位符，写出来的内容会对每个商品都一样。</span>}
          </div>
          {!recordsReady ? (
            <div className="alert xgj-inline-alert">
              <Info size={15} />
              <span>还没有读到分享记录，占位符暂时填不上值。点右上角「刷新分享记录」，程序会向每个已登录网盘查询一次。</span>
            </div>
          ) : plan.missing.length > 0 && (
            <div className="alert alert-warn xgj-inline-alert">
              <AlertTriangle size={15} />
              <span>
                模板里的 {plan.missing.map((key) => `{${key}}`).join("、")} 这次没有取到分享链接 ——
                直接写入会把附言里那一段变成空白，所以已禁止执行。请先确认对应网盘的分享记录里有命中项。
              </span>
            </div>
          )}
        </div>
      </div>

      {/* ---------------------------------------------------- 2. 链接来源 */}
      <div className="panel">
        <div className="panel-head">
          <div>
            <strong>链接来源</strong>
            <span>从「我的分享」里按文件名关键词挑出要用的那一条</span>
          </div>
          <div className="xgj-head-actions">
            <Button
              variant="ghost"
              compact
              icon={<RefreshCw className={recordsLoading ? "spin" : ""} size={14} />}
              disabled={recordsLoading}
              onClick={() => void refreshRecords()}
            >
              {recordsLoading ? "读取中" : "刷新分享记录"}
            </Button>
            {/* 加来源要选网盘：键名、默认名字、模板里插的那一行都由网盘决定，不能让用户对着
                一个默认"百度"再自己去改 —— 改完模板里那一行就对不上了。 */}
            <div className="xgj-add" ref={addRef}>
              <Button variant="ghost" compact icon={<Plus size={14} />} onClick={() => setAddOpen((open) => !open)}>
                添加来源
              </Button>
              {addOpen && (
                <div className="xgj-add-menu">
                  <p className="xgj-add-title">选择要新增的网盘来源</p>
                  {providerList.map((provider) => (
                    <button
                      key={provider.id}
                      type="button"
                      className="xgj-add-item"
                      onClick={() => { addRule(provider.id); setAddOpen(false); }}
                    >
                      <span>{provider.name}</span>
                      <span className="xgj-add-key">{`{${nextSourceKey(provider.id, config.sources)}}`}</span>
                    </button>
                  ))}
                  <p className="xgj-add-note">
                    新增来源会同时在发货附言模板里加一行；填好文件名关键词、刷新分享记录后才会命中。
                  </p>
                </div>
              )}
            </div>
          </div>
        </div>

        <div className="xgj-rules">
          {config.sources.map((rule, index) => {
            const pick = plan.picks.find((item) => item.rule.key === rule.key);
            const used = templateKeys.some((key) => key === rule.key || key === `${rule.key}_pwd`);
            return (
              <div className={`xgj-rule ${used ? "" : "is-unused"}`} key={`${rule.key}-${index}`}>
                <input
                  className="xgj-input xgj-input-key"
                  value={rule.key}
                  spellCheck={false}
                  onChange={(event) => setRule(index, { key: event.target.value.replace(/[^A-Za-z0-9_]/g, "") })}
                  title="占位符键名，模板里用 {键名} 引用"
                />
                <input
                  className="xgj-input"
                  value={rule.label}
                  onChange={(event) => setRule(index, { label: event.target.value })}
                  title="界面上显示的名字"
                />
                <select
                  className="xgj-input xgj-select"
                  value={rule.providerId}
                  onChange={(event) => setRule(index, { providerId: event.target.value as ProviderId })}
                >
                  {providerList.map((provider) => (
                    <option key={provider.id} value={provider.id}>{provider.name}</option>
                  ))}
                </select>
                <input
                  className="xgj-input xgj-input-keyword"
                  value={rule.keyword}
                  placeholder="文件名关键词"
                  onChange={(event) => setRule(index, { keyword: event.target.value })}
                  title="分享文件名里包含这个词就算命中；留空则不会匹配任何分享"
                />
                <span
                  className={`xgj-rule-hit ${recordsReady && pick?.record ? (pick.stale ? "is-stale" : "is-ok") : "is-none"}`}
                  title={recordsReady && pick ? describeXgjPick(pick) : undefined}
                >
                  {!recordsReady ? "待读取" : pick?.record ? (pick.stale ? "命中的分享已失效" : "已命中") : "未命中"}
                </span>
                <IconButton label="删除这条来源" danger onClick={() => removeRule(index)}>
                  <Trash2 size={14} />
                </IconButton>
                <p className="xgj-rule-note">
                  {!used && <span className="xgj-rule-warn">模板里没有引用 {"{" + rule.key + "}"}，这条规则不会生效。 </span>}
                  {!recordsReady
                    ? "还没有读取分享记录"
                    : pick ? describeXgjPick(pick) : `在${providerFor(rule.providerId).name}的分享记录里找文件名含「${rule.keyword || "（未填）"}」的那条`}
                </p>
              </div>
            );
          })}
          {!config.sources.length && (
            <p className="muted">还没有来源规则，点右上角「添加来源」。</p>
          )}
        </div>
      </div>

      {/* ------------- 3. 商品两栏：已设置发货（可写入） + 销售中（可勾选复制发货设置） */}
      <div className="xgj-columns">
        <div className="panel">
          <div className="panel-head">
            <div>
              <strong>已设置-买家付款后发货 · 商品与差异</strong>
              <span>{consigns.length ? "勾选要同步的商品，只有真的变了的才会写入" : "点右上角「读取发货设置」把商品列表读回来"}</span>
            </div>
            {consigns.length > 0 && (
              <div className="xgj-head-actions">
                <Button
                  variant="ghost"
                  compact
                  onClick={() => persist({ ...config, productIds: consigns.map((item) => item.productId) }, true)}
                >
                  全选
                </Button>
                <Button variant="ghost" compact onClick={() => persist({ ...config, productIds: [] }, true)}>全不选</Button>
              </div>
            )}
          </div>

          {consigns.length ? (
            <div className="xgj-products">
              {consigns.map((item) => {
                const checked = pickedIds.has(item.productId);
                const target = plan.targets.find((row) => row.productId === item.productId);
                const expanded = openDiff === item.productId;
                return (
                  <div className={`xgj-product ${checked ? "is-checked" : ""}`} key={item.productId}>
                    <label className="xgj-product-head">
                      <input type="checkbox" checked={checked} onChange={() => toggleProduct(item.productId)} />
                      <span className="xgj-product-title" title={item.title}>{item.title || `商品 ${item.productId}`}</span>
                      <span className="xgj-product-id">#{item.productId}</span>
                      {target && (
                        <StatusPill
                          tone={target.changed ? "warn" : "ok"}
                          label={target.changed ? "附言有变化" : "已是最新"}
                        />
                      )}
                      {target?.changed && (
                        <Button variant="ghost" compact onClick={() => setOpenDiff(expanded ? null : item.productId)}>
                          {expanded ? "收起对比" : "查看对比"}
                        </Button>
                      )}
                    </label>
                    {expanded && target && (
                      <div className="xgj-diff">
                        <div className="xgj-diff-col">
                          <span className="xgj-diff-label">现在闲管家里的附言</span>
                          <pre className="xgj-pre">{target.current || "（空）"}</pre>
                        </div>
                        <div className="xgj-diff-col">
                          <span className="xgj-diff-label">这次要写入的附言</span>
                          <div className="xgj-diff-lines">
                            {target.diff.map((line, lineIndex) => <DiffLine key={lineIndex} line={line} />)}
                          </div>
                        </div>
                      </div>
                    )}
                    {!expanded && target?.changed && (
                      <p className="xgj-product-note">
                        变更行：{target.diff.filter((line) => line.kind !== "same").length} 行
                      </p>
                    )}
                    {!target && checked && (
                      <p className="xgj-product-note is-warn">这条发货设置没有 consign_id，闲管家接口不支持改它的附言。</p>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <EmptyState
              compact
              icon={<Store size={26} />}
              title={ready ? "还没有读到发货设置" : "先连接闲管家"}
              description={ready
                ? "点右上角「读取发货设置」，程序会打开闲管家页面把商品与当前附言读回来（首次约 5~10 秒）。"
                : "点右上角「登录闲管家」，登录完成后就能读取商品与发货附言。"}
            />
          )}

          {orphanPicked.length > 0 && (
            <div className="alert xgj-inline-alert">
              <Info size={15} />
              <span>
                勾选里还有 {orphanPicked.length} 个商品不在这次读到的列表中（{orphanPicked.join("、")}）——
                可能是商品已下架，也可能是正在卖但还没设置发货（见「销售中商品」那栏）。它们不会被写入。
              </span>
            </div>
          )}
        </div>

        {/*
          销售中商品 —— 2026-09-14 用户要求新开的这一栏。

          为什么要单独一栏：「已设置-买家付款后发货」只列**配过发货设置**的商品，
          正在卖却从没配过发货的那些根本不会出现 —— 而买家付款后不会自动发货的
          恰恰就是它们。这一栏把在售商品全列出来，没配过的排最前面。

          「未设置发货」的商品**可以勾选**，勾选后交给页面底部唯一的写入入口：先自动以闲管家
          里当前已配置的那套发货设置为来源走「复制 / 粘贴设置」（`/v1/kami/consign/copy`，
          用户不用挑模板商品），拿到 consign_id 后立刻把上方发货附言模板写进去 ——
          2026-09-15 用户明确要的就是「勾选 → 模板直接写入闲管家」。这一栏自己**不再挂
          按钮**，否则用户会去点底部那个大按钮、看到它因为"左栏没勾选"而变灰。
        */}
        <div className="panel xgj-onsale">
          <div className="panel-head">
            <div>
              <strong>销售中商品</strong>
              <span>{products.length
                ? `${products.length} 个正在卖${onSaleUnset ? `，其中 ${onSaleUnset} 个还没设置发货` : "，都已设置发货"}`
                : "正在卖的商品都在这里；还没设置发货的会排在最前面"}</span>
            </div>
            {onSaleUnset > 0 && <StatusPill tone="warn" label={`${onSaleUnset} 个未设置发货`} />}
          </div>

          {onSaleUnset > 0 && consigns.some((item) => item.consignId) && (
            /*
              这里**不再放按钮**：写入入口只有页面底部那一个「写入闲管家」。以前这一栏
              自带一个「写入发货附言模板」，用户勾了这里的商品却去点底部那个（灰的）
              大按钮，看到"还没有勾选要同步的商品"，就以为工具不给他写（2026-09-15）。
              留一段说明，把"勾选后会发生什么、去点哪个按钮"说清楚就够了。
            */
            <div className="xgj-onsale-copy">
              <span>
                勾上要卖的还没配发货的商品，再到页面底部点<strong>「写入闲管家」</strong>：
                它们会先按<strong>当前已配置的发货设置</strong>复制一份，随后把上方
                <strong>发货附言模板</strong>写进去。
                {!plan.rendered.trim() && <em className="xgj-copy-warn">（模板还是空的，写不了）</em>}
                {plan.rendered.trim() && plan.missing.length > 0 && (
                  <em className="xgj-copy-warn">（{plan.missing.map((key) => `{${key}}`).join("、")} 未取到链接，写不了）</em>
                )}
              </span>
            </div>
          )}

          {onSaleSorted.length ? (
            <div className="xgj-onsale-list">
              {onSaleSorted.map((item) => {
                const unset = !item.consignId;
                // 有 consign_id 却不在左栏 → 它配的是**别的**发货方式（收货后赠送 /
                // 好评后赠送），本页只写「买家付款后发货」，所以这里不说是可同步的。
                const otherType = !unset && !consigns.some((row) => row.productId === item.productId);
                return (
                  <div className={`xgj-onsale-item ${unset ? "is-unset" : ""}`} key={item.productId}>
                    <span className="xgj-onsale-title" title={item.title}>{item.title || `商品 ${item.productId}`}</span>
                    <span className="xgj-product-id">#{item.productId}</span>
                    {unset ? (
                      <>
                        <input
                          type="checkbox"
                          checked={copyPicked.includes(item.productId)}
                          onChange={() => toggleCopyPick(item.productId)}
                          aria-label={`给「${item.title || item.productId}」补配发货设置并写入发货附言模板`}
                        />
                        <StatusPill tone="warn" label="未设置发货" />
                      </>
                    ) : otherType ? (
                      <StatusPill tone="idle" label="已设置其它发货方式" />
                    ) : (
                      <StatusPill tone="ok" label="已设置-买家付款后发货" />
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <EmptyState
              compact
              icon={<Store size={26} />}
              title={ready ? "还没有读到销售中商品" : "先连接闲管家"}
              description={ready
                ? "点右上角「读取发货设置」，正在卖的商品会列在这里，没设置发货的排最前面。"
                : "登录闲管家后，这里会列出所有正在卖的商品，还没设置发货的会标出来。"}
            />
          )}

          {productsError && (
            <div className="alert xgj-inline-alert">
              <Info size={15} />
              <span>销售中列表这次没读到：{productsError}。「商品与差异」里的发货设置不受影响。</span>
            </div>
          )}
        </div>
      </div>

      {/* ---------------------------------------------------- 4. 执行 */}
      <div className="panel xgj-run">
        <div className="xgj-run-main">
          <div className="xgj-run-title">
            {blockReason
              ? <><AlertTriangle size={15} /> {blockReason}</>
              : <><ShieldCheck size={15} /> {writeSummary}</>}
          </div>
          <p className="xgj-run-note">
            写入只改「发货附言」这一个字段，不会动发货方式、限购、自动发货规则等其它设置。
            等值内容会被跳过，所以重复点不会把闲管家的「最后修改时间」刷成当前时间。
            {copyPicked.length > 0 && " 销售中那几个还没配过发货的，会先复制一份你现在的发货设置，再写附言。"}
          </p>
        </div>
        <Button
          variant="primary"
          icon={applying ? <LoaderCircle className="spin" size={15} /> : <ShieldCheck size={15} />}
          disabled={Boolean(blockReason) || applying}
          onClick={() => void writeAll()}
        >
          {applying ? "正在写入" : `写入闲管家${pendingWrites ? `（${pendingWrites}）` : ""}`}
        </Button>
      </div>

      {result && (
        <div className={`alert ${result.failed.length ? "alert-warn" : ""}`}>
          {result.failed.length ? <AlertTriangle size={16} /> : <Check size={16} />}
          <div>
            <strong>{result.written} 个商品已更新{result.failed.length ? `，${result.failed.length} 个失败` : ""}</strong>
            {result.failed.map((item) => (
              <span key={item.title}>{item.title || "（无标题商品）"}：{item.message}</span>
            ))}
          </div>
        </div>
      )}

      <div className="note">
        <Info size={15} />
        <span>
          闲管家的接口需要它自己网页里的签名，所以云桥是开一个隐藏窗口把页面加载起来、直接调它自己的接口，
          签名交给页面算 —— 对方换算法时这里不用跟着改。登录态存在云桥的独立目录里，与四家网盘的账号互不影响。
          {configLoaded ? "" : " 正在读取本机配置…"}
        </span>
      </div>
    </section>
  );
}

/**
 * 一行 diff。
 *
 * 不做成"左右两栏的红绿块"：附言是固定模板，绝大多数行是 `same`，
 * 用户要看的只是"哪一行换了"。所以 `same` 只淡淡地列出来，变更行才加底色。
 */
function DiffLine({ line }: { line: XgjDiffLine }) {
  const text = line.kind === "removed" ? line.before : line.after;
  const mark = line.kind === "same" ? " " : line.kind === "changed" ? "~" : line.kind === "added" ? "+" : "-";
  return (
    <div className={`xgj-diff-line is-${line.kind}`}>
      <span className="xgj-diff-mark">{mark}</span>
      <span className="xgj-diff-text">{text || " "}</span>
    </div>
  );
}
