import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Alert,
  AppBar,
  Box,
  Button,
  Chip,
  CircularProgress,
  Container,
  CssBaseline,
  Divider,
  IconButton,
  Paper,
  Stack,
  ThemeProvider,
  Toolbar,
  Tooltip,
  Typography,
  createTheme
} from "@mui/material";
import {
  CheckCircle,
  CloudOff,
  ContentCopy,
  DarkMode,
  GitHub,
  LightMode,
  Link as LinkIcon,
  PlayArrow,
  Refresh,
  Schedule,
  Warning
} from "@mui/icons-material";
import QRCode from "qrcode";

const REPOSITORY = import.meta.env.VITE_REPOSITORY || "";
const BRANCH = import.meta.env.VITE_CONFIG_BRANCH || "config";
const REFRESH_MS = 30000;

// The live config is published by the runner to the `config` branch; the
// bundled ./config.json is only an offline placeholder.
const SOURCES = [
  REPOSITORY && `https://raw.githubusercontent.com/${REPOSITORY}/${BRANCH}/config.json`,
  "./config.json"
].filter(Boolean);

const relative = new Intl.RelativeTimeFormat("fa", { numeric: "auto" });

function formatAgo(iso) {
  const seconds = (Date.now() - new Date(iso).getTime()) / 1000;
  if (!Number.isFinite(seconds)) return "—";
  if (seconds < 60) return "چند ثانیه پیش";
  if (seconds < 3600) return relative.format(-Math.round(seconds / 60), "minute");
  if (seconds < 86400) return relative.format(-Math.round(seconds / 3600), "hour");
  return relative.format(-Math.round(seconds / 86400), "day");
}

function formatRemaining(iso) {
  const seconds = (new Date(iso).getTime() - Date.now()) / 1000;
  if (!Number.isFinite(seconds) || seconds <= 0) return "منقضی شده";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return hours > 0 ? `${hours} ساعت و ${minutes} دقیقه` : `${minutes} دقیقه`;
}

function deriveStatus(state) {
  if (!state || state.status !== "online") return "offline";
  const age = Date.now() - new Date(state.updatedAt).getTime();
  const limit = (state.heartbeatSeconds || 120) * 3000;
  return age < limit ? "online" : "stale";
}

const STATUS = {
  online: { label: "آنلاین", color: "success", icon: <CheckCircle /> },
  stale: { label: "قطع‌شده", color: "warning", icon: <Warning /> },
  offline: { label: "آفلاین", color: "default", icon: <CloudOff /> }
};

async function loadConfig() {
  let lastError = null;
  for (const source of SOURCES) {
    try {
      const response = await fetch(`${source}?t=${Date.now()}`, { cache: "no-store" });
      if (!response.ok) throw new Error(`${source}: HTTP ${response.status}`);
      return { state: await response.json(), source };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error("no config source");
}

function QrCode({ value }) {
  const [dataUrl, setDataUrl] = useState("");
  useEffect(() => {
    let alive = true;
    QRCode.toDataURL(value, { width: 220, margin: 1 })
      .then(url => { if (alive) setDataUrl(url); })
      .catch(() => { if (alive) setDataUrl(""); });
    return () => { alive = false; };
  }, [value]);
  if (!dataUrl) return null;
  return (
    <Box
      component="img"
      src={dataUrl}
      alt="QR"
      sx={{ width: 200, height: 200, borderRadius: 2, bgcolor: "#fff", p: 1 }}
    />
  );
}

function CopyButton({ value, onCopied }) {
  return (
    <Button
      size="small"
      variant="outlined"
      startIcon={<ContentCopy />}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          onCopied();
        } catch { /* clipboard blocked: the text stays selectable */ }
      }}
    >
      کپی
    </Button>
  );
}

function LinkCard({ link, onCopied }) {
  return (
    <Paper variant="outlined" sx={{ p: 2.5, borderRadius: 3 }}>
      <Stack direction="row" alignItems="center" spacing={1} sx={{ mb: 1.5 }}>
        <LinkIcon color="primary" fontSize="small" />
        <Typography fontWeight={700} sx={{ flex: 1 }}>{link.name}</Typography>
        <Chip size="small" label={link.protocol.toUpperCase()} variant="outlined" />
      </Stack>
      <Stack direction={{ xs: "column", sm: "row" }} spacing={2} alignItems="center">
        <Box className="ltr" sx={{ flex: 1, fontSize: 12.5, p: 1.5, borderRadius: 2, bgcolor: "action.hover" }}>
          {link.uri}
        </Box>
        <QrCode value={link.uri} />
      </Stack>
      <Stack direction="row" spacing={1} sx={{ mt: 1.5 }}>
        <CopyButton value={link.uri} onCopied={onCopied} />
      </Stack>
    </Paper>
  );
}

export default function App() {
  const [dark, setDark] = useState(true);
  const [state, setState] = useState(null);
  const [source, setSource] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [copied, setCopied] = useState(false);

  const theme = useMemo(() => createTheme({
    direction: "rtl",
    palette: {
      mode: dark ? "dark" : "light",
      primary: { main: "#7c4dff" },
      secondary: { main: "#00bcd4" },
      background: dark ? { default: "#090b0f", paper: "#10141b" } : { default: "#f4f5f7", paper: "#ffffff" }
    },
    shape: { borderRadius: 12 },
    typography: { fontFamily: "Vazirmatn, Inter, system-ui, sans-serif" }
  }), [dark]);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const result = await loadConfig();
      setState(result.state);
      setSource(result.source);
      setError("");
    } catch (loadError) {
      setError(loadError.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, REFRESH_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  const status = deriveStatus(state);
  const meta = STATUS[status];
  const links = state?.links ?? [];
  const notifyCopied = () => {
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <ThemeProvider theme={theme}>
      <CssBaseline />
      <AppBar position="static" elevation={0} color="transparent" sx={{ borderBottom: 1, borderColor: "divider" }}>
        <Toolbar sx={{ gap: 1 }}>
          <GitHub />
          <Typography fontWeight={700} sx={{ flex: 1 }}>کانفیگ رانر</Typography>
          <Chip size="small" icon={meta.icon} label={meta.label} color={meta.color} variant="outlined" />
          <Tooltip title="بروزرسانی">
            <IconButton onClick={refresh}>
              {loading ? <CircularProgress size={20} /> : <Refresh />}
            </IconButton>
          </Tooltip>
          <Tooltip title="تغییر تم">
            <IconButton onClick={() => setDark(value => !value)}>
              {dark ? <LightMode /> : <DarkMode />}
            </IconButton>
          </Tooltip>
        </Toolbar>
      </AppBar>

      <Container maxWidth="md" sx={{ py: 4 }}>
        <Stack spacing={3}>
          <Paper variant="outlined" sx={{ p: 3, borderRadius: 3 }}>
            <Stack spacing={1.5}>
              <Typography variant="h5" fontWeight={800}>لینک‌های ساخته‌شده روی رانر</Typography>
              <Typography color="text.secondary" variant="body2">
                رانر گیت‌هاب، Xray را اجرا می‌کند و لینک کانفیگ را در شاخه <code>{BRANCH}</code> همین مخزن منتشر می‌کند؛ این صفحه همان لینک را نشان می‌دهد.
              </Typography>
              <Divider />
              <Stack direction={{ xs: "column", sm: "row" }} spacing={3}>
                <Box>
                  <Typography variant="caption" color="text.secondary">آخرین بروزرسانی</Typography>
                  <Typography fontWeight={600}>{state?.updatedAt ? formatAgo(state.updatedAt) : "—"}</Typography>
                </Box>
                <Box>
                  <Typography variant="caption" color="text.secondary">زمان باقی‌مانده</Typography>
                  <Typography fontWeight={600}>{state?.expiresAt ? formatRemaining(state.expiresAt) : "—"}</Typography>
                </Box>
                <Box sx={{ flex: 1, minWidth: 0 }}>
                  <Typography variant="caption" color="text.secondary">آدرس تونل</Typography>
                  <Typography className="ltr" sx={{ fontSize: 13 }}>{state?.publicUrl || "—"}</Typography>
                </Box>
              </Stack>
            </Stack>
          </Paper>

          {error && <Alert severity="error">خواندن کانفیگ ممکن نشد: {error}</Alert>}
          {copied && <Alert severity="success">در کلیپ‌بورد کپی شد.</Alert>}

          {status !== "online" && (
            <Alert severity={status === "stale" ? "warning" : "info"} icon={<PlayArrow />}>
              {status === "stale"
                ? "ضربان رانر قطع شده است؛ احتمالاً کار متوقف یا لغو شده. workflow را دوباره اجرا کنید."
                : "هیچ کانفیگ فعالی وجود ندارد. از تب Actions، workflow «Config Runner» را اجرا کنید."}
            </Alert>
          )}

          {links.map(link => <LinkCard key={link.name} link={link} onCopied={notifyCopied} />)}

          {state?.subscriptionUrl && (
            <Paper variant="outlined" sx={{ p: 2.5, borderRadius: 3 }}>
              <Stack spacing={1.5}>
                <Stack direction="row" alignItems="center" spacing={1}>
                  <Schedule color="primary" fontSize="small" />
                  <Typography fontWeight={700}>لینک اشتراک (Subscription)</Typography>
                </Stack>
                <Box className="ltr" sx={{ fontSize: 13, p: 1.5, borderRadius: 2, bgcolor: "action.hover" }}>
                  {state.subscriptionUrl}
                </Box>
                <Stack direction="row">
                  <CopyButton value={state.subscriptionUrl} onCopied={notifyCopied} />
                </Stack>
              </Stack>
            </Paper>
          )}

          <Paper variant="outlined" sx={{ p: 2.5, borderRadius: 3 }}>
            <Typography fontWeight={700} sx={{ mb: 1 }}>راهنما</Typography>
            <Stack component="ol" spacing={1} sx={{ m: 0, paddingInlineStart: 3, typography: "body2" }}>
              <li>به تب <b>Actions</b> مخزن بروید و workflow «Config Runner» را با دکمه <b>Run workflow</b> اجرا کنید.</li>
              <li>رانر، Xray و تونل Cloudflare را بالا می‌آورد و لینک‌ها را در شاخه <code>{BRANCH}</code> منتشر می‌کند.</li>
              <li>این صفحه هر ۳۰ ثانیه خودکار بروزرسانی می‌شود؛ دکمه بروزرسانی برای دریافت فوری است.</li>
              <li>لینک یا QR را در v2rayNG، Hiddify، Streisand یا V2Box وارد کنید.</li>
            </Stack>
            {source && (
              <Typography variant="caption" color="text.secondary" sx={{ display: "block", mt: 2 }} className="ltr">
                {source}
              </Typography>
            )}
          </Paper>
        </Stack>
      </Container>
    </ThemeProvider>
  );
}
