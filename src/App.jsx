import { useEffect, useRef, useState } from "react";

const API_BASE = "https://your-proxy.onrender.com";

// --------- helpers ----------

function classifyBuildUp(oiCh, priceCh) {
  if (oiCh > 0 && priceCh > 0) return "Long Build-up";
  if (oiCh > 0 && priceCh < 0) return "Short Build-up";
  if (oiCh < 0 && priceCh < 0) return "Long Unwinding";
  if (oiCh < 0 && priceCh > 0) return "Short Covering";
  return "Mixed";
}

function calcMaxPain(chain, spot) {
  let bestStrike = null;
  let bestPain = Infinity;
  for (const row of chain) {
    const k = row.strike;
    const cePain = row.ce.oi * Math.max(0, k - spot);
    const pePain = row.pe.oi * Math.max(0, spot - k);
    const total = cePain + pePain;
    if (total < bestPain) {
      bestPain = total;
      bestStrike = k;
    }
  }
  return bestStrike;
}

function calcPcr(chain) {
  let ce = 0,
    pe = 0;
  for (const r of chain) {
    ce += r.ce.oi;
    pe += r.pe.oi;
  }
  return ce ? pe / ce : 0;
}

function getAtmStrike(chain, spot) {
  let best = chain[0]?.strike ?? 0;
  let diff = Infinity;
  for (const r of chain) {
    const d = Math.abs(r.strike - spot);
    if (d < diff) {
      diff = d;
      best = r.strike;
    }
  }
  return best;
}

function playBeep() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 900;
    osc.type = "sine";
    osc.connect(gain);
    gain.connect(ctx.destination);
    gain.gain.setValueAtTime(0.001, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.15, ctx.currentTime + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.4);
    osc.start();
    osc.stop(ctx.currentTime + 0.45);
  } catch {
    // ignore
  }
}

function generateSignal({ spot, maxPain, pcr, ceBU, peBU, mode, oiSpikeBias }) {
  let CE = 0;
  let PE = 0;
  const reasons = [];

  const maxPainWeight = mode === "SCALPER" ? 20 : 25;
  const pcrWeight = mode === "SCALPER" ? 15 : 20;
  const buildWeight = mode === "SCALPER" ? 8 : 10;

  if (spot > maxPain) {
    PE += maxPainWeight;
    reasons.push("Spot > Max Pain → Bearish bias (PE).");
  } else {
    CE += maxPainWeight;
    reasons.push("Spot < Max Pain → Bullish bias (CE).");
  }

  if (pcr > 1.05) {
    PE += pcrWeight;
    reasons.push("PCR > 1.05 → Put-heavy → downside risk (PE).");
  } else if (pcr < 0.9) {
    CE += pcrWeight;
    reasons.push("PCR < 0.90 → Call-heavy → upside bias (CE).");
  } else {
    reasons.push("PCR neutral range → trend साफ नहीं है.");
  }

  ceBU.forEach((b) => {
    if (b === "Short Build-up") {
      PE += buildWeight;
      reasons.push("CE Short Build-up → upside capped, bearish tilt.");
    } else if (b === "Long Build-up") {
      CE += buildWeight;
      reasons.push("CE Long Build-up → upside momentum.");
    }
  });

  peBU.forEach((b) => {
    if (b === "Long Build-up") {
      PE += buildWeight;
      reasons.push("PE Long Build-up → traders hedging downside.");
    } else if (b === "Short Build-up") {
      CE += buildWeight;
      reasons.push("PE Short Build-up → strong support, bullish tilt.");
    }
  });

  if (oiSpikeBias === "UP") {
    CE += 10;
    reasons.push("ATM OI spike on PE side → scalp upside (CE).");
  } else if (oiSpikeBias === "DOWN") {
    PE += 10;
    reasons.push("ATM OI spike on CE side → scalp downside (PE).");
  }

  const total = CE + PE || 1;
  const cePct = Math.round((CE / total) * 100);
  const pePct = Math.round((PE / total) * 100);

  let side = "WAIT";
  let confidence = Math.max(cePct, pePct);

  let minEdge = 15;
  let minConf = mode === "SAFE" ? 70 : 60;

  if (mode === "SCALPER") {
    minEdge = 10;
    minConf = 55;
  } else if (mode === "PRO") {
    minEdge = 18;
    minConf = 65;
  }

  if (cePct >= minConf && cePct - pePct >= minEdge) {
    side = "CE";
    confidence = cePct;
  } else if (pePct >= minConf && pePct - cePct >= minEdge) {
    side = "PE";
    confidence = pePct;
  } else {
    reasons.push("Edge strong नहीं है → better to WAIT.");
  }

  return { side, confidence, cePct, pePct, reasons };
}

export default function App() {
  const [theme, setTheme] = useState("dark");
  const [symbol, setSymbol] = useState("NIFTY");
  const [mode, setMode] = useState("SCALPER");
  const [expiryList, setExpiryList] = useState([]);
  const [selectedExpiry, setSelectedExpiry] = useState("NEAREST");
  const [spot, setSpot] = useState(null);
  const [maxPain, setMaxPain] = useState(null);
  const [pcr, setPcr] = useState(null);
  const [atmStrike, setAtmStrike] = useState(null);
  const [ceNear, setCeNear] = useState([]);
  const [peNear, setPeNear] = useState([]);
  const [heatmapRows, setHeatmapRows] = useState([]);
  const [trendLabel, setTrendLabel] = useState("Calculating…");
  const [signal, setSignal] = useState(null);
  const [status, setStatus] = useState("");
  const [loading, setLoading] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [strikeWidth, setStrikeWidth] = useState(50);

  const prevSignalRef = useRef(null);
  const prevChainRef = useRef(null);

  useEffect(() => {
    document.documentElement.className = theme === "light" ? "light" : "";
  }, [theme]);

  async function fetchOptionChain(symbolArg) {
    const res = await fetch(`${API_BASE}/nse/optionchain?symbol=${symbolArg}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async function loadData(manual = false) {
    try {
      if (manual) setStatus("Fetching from NSE via proxy…");
      setLoading(true);

      const json = await fetchOptionChain(symbol);
      const records = json.records;
      const spotValue = records.underlyingValue;
      const allData = records.data || [];
      const expiries = records.expiryDates || [];

      setExpiryList(expiries);

      let useExpiry = selectedExpiry;
      if (useExpiry === "NEAREST" || !expiries.includes(useExpiry)) {
        useExpiry = expiries[0];
      }

      const filtered = allData.filter((row) => row.expiryDate === useExpiry);

      const chain = filtered.map((d) => ({
        strike: d.strikePrice,
        ce: {
          oi: d.CE?.openInterest || 0,
          oiCh: d.CE?.changeinOpenInterest || 0,
          priceCh: d.CE?.change || 0,
        },
        pe: {
          oi: d.PE?.openInterest || 0,
          oiCh: d.PE?.changeinOpenInterest || 0,
          priceCh: d.PE?.change || 0,
        },
      }));

      if (!chain.length) throw new Error("No option-chain rows after expiry filter.");

      const atm = getAtmStrike(chain, spotValue);

      // Build-up card ke liye only ATM ±1/±2
      const near = chain.filter(
        (r) =>
          r.strike === atm ||
          r.strike === atm - strikeWidth ||
          r.strike === atm + strikeWidth
      );

      const ceBU = near.map((r) => classifyBuildUp(r.ce.oiCh, r.ce.priceCh));
      const peBU = near.map((r) => classifyBuildUp(r.pe.oiCh, r.pe.priceCh));

      // Heatmap: ATM ±10 strikes (50-point step मानके)
      const HEATMAP_RANGE = 10 * 50;
      const hm = chain.filter((r) => Math.abs(r.strike - atm) <= HEATMAP_RANGE);
      const heatmap = hm.map((r) => ({
        strike: r.strike,
        ceOi: r.ce.oi,
        peOi: r.pe.oi,
        ceOiCh: r.ce.oiCh,
        peOiCh: r.pe.oiCh,
        ceBuild: classifyBuildUp(r.ce.oiCh, r.ce.priceCh),
        peBuild: classifyBuildUp(r.pe.oiCh, r.pe.priceCh),
      }));

      const mp = calcMaxPain(chain, spotValue);
      const pcrVal = calcPcr(chain);

      // simple approx OI spike at ATM
      let oiSpikeBias = null;
      if (prevChainRef.current) {
        const prevAtm = prevChainRef.current.find((x) => x.strike === atm);
        const currAtm = chain.find((x) => x.strike === atm);
        if (prevAtm && currAtm) {
          const ceDiff = currAtm.ce.oi - prevAtm.ce.oi;
          const peDiff = currAtm.pe.oi - prevAtm.pe.oi;
          if (peDiff - ceDiff > 2000) oiSpikeBias = "UP";
          else if (ceDiff - peDiff > 2000) oiSpikeBias = "DOWN";
        }
      }
      prevChainRef.current = chain;

      const sig = generateSignal({
        spot: spotValue,
        maxPain: mp,
        pcr: pcrVal,
        ceBU,
        peBU,
        mode,
        oiSpikeBias,
      });

      let tLabel = "Range / Neutral (approx Supertrend/VWAP)";
      if (sig.side === "CE" && sig.confidence >= 60)
        tLabel = "Uptrend Bias (Supertrend/VWAP style)";
      else if (sig.side === "PE" && sig.confidence >= 60)
        tLabel = "Downtrend Bias (Supertrend/VWAP style)";

      setSpot(spotValue);
      setMaxPain(mp);
      setPcr(pcrVal);
      setAtmStrike(atm);
      setCeNear(
        near.map((r, idx) => ({
          strike: r.strike,
          build: ceBU[idx],
        }))
      );
      setPeNear(
        near.map((r, idx) => ({
          strike: r.strike,
          build: peBU[idx],
        }))
      );
      setHeatmapRows(heatmap);
      setTrendLabel(tLabel);
      setSignal(sig);
      setSelectedExpiry(useExpiry);
      setStatus("Live data loaded ✔");

      const prevSide = prevSignalRef.current;
      if (prevSide && sig.side !== "WAIT" && sig.side !== prevSide) {
        playBeep();
        window.alert(
          `New ${mode} signal: BUY ${sig.side} (Confidence ${sig.confidence}%)`
        );
      }
      prevSignalRef.current = sig.side;
    } catch (err) {
      console.error(err);
      setStatus("Error: " + err.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadData(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol, mode, strikeWidth]);

  useEffect(() => {
    if (!autoRefresh) return;
    const id = setInterval(() => {
      loadData(false);
    }, 5000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoRefresh, symbol, selectedExpiry, mode, strikeWidth]);

  // Heatmap scaling
  const maxCeOi = heatmapRows.reduce((m, r) => (r.ceOi > m ? r.ceOi : m), 0) || 1;
  const maxPeOi = heatmapRows.reduce((m, r) => (r.peOi > m ? r.peOi : m), 0) || 1;

  return (
    <div className="app-shell">
      {/* HEADER */}
      <div className="card">
        <div className="card-header">
          <div>
            <div className="card-title">⚡ Nifty / BankNifty CE/PE Auto Analyzer - Developed by Mangeshh Gaykar</div>
            <div className="card-subtitle">
              Live NSE Option Chain • Max Pain • PCR • Trend Bias (Supertrend/VWAP
              style) • Auto Refresh
            </div>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              className="theme-toggle"
              onClick={() =>
                setTheme((t) => (t === "dark" ? "light" : "dark"))
              }
            >
              {theme === "dark" ? "🌞 Light" : "🌙 Dark"}
            </button>
            <button
              className="button button-pill"
              onClick={() => setAutoRefresh((v) => !v)}
            >
              {autoRefresh ? "⏸ Auto-refresh ON" : "▶ Auto-refresh OFF"}
            </button>
          </div>
        </div>

        {/* Index + Expiry */}
        <div style={{ marginTop: 10 }} className="grid grid-2">
          <div>
            <div className="field-label">Index</div>
            <select
              className="select"
              value={symbol}
              onChange={(e) => {
                setSymbol(e.target.value);
                setSignal(null);
                setStatus("Index changed, fetching…");
              }}
            >
              <option value="NIFTY">NIFTY 50</option>
              <option value="BANKNIFTY">BANKNIFTY</option>
            </select>
          </div>
          <div>
            <div className="field-label">Expiry</div>
            <select
              className="select"
              value={selectedExpiry}
              onChange={(e) => setSelectedExpiry(e.target.value)}
            >
              <option value="NEAREST">Nearest</option>
              {expiryList.map((ex) => (
                <option key={ex} value={ex}>
                  {ex}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Modes */}
        <div className="mode-pill-group">
          <div
            className={
              "mode-pill " + (mode === "SCALPER" ? "mode-pill-active" : "")
            }
            onClick={() => setMode("SCALPER")}
          >
            ⚡ Scalper Mode (Fast)
          </div>
          <div
            className={"mode-pill " + (mode === "SAFE" ? "mode-pill-active" : "")}
            onClick={() => setMode("SAFE")}
          >
            🛡 Safe Trader Mode
          </div>
          <div
            className={"mode-pill " + (mode === "PRO" ? "mode-pill-active" : "")}
            onClick={() => setMode("PRO")}
          >
            📊 Pro / MarketPulse View
          </div>
        </div>

        {/* Strike width (ATM ±1 / ±2) */}
        <div className="mode-pill-group">
          <div
            className={
              "mode-pill " + (strikeWidth === 50 ? "mode-pill-active" : "")
            }
            onClick={() => setStrikeWidth(50)}
          >
            ATM ± 1 Strike
          </div>
          <div
            className={
              "mode-pill " + (strikeWidth === 100 ? "mode-pill-active" : "")
            }
            onClick={() => setStrikeWidth(100)}
          >
            ATM ± 2 Strikes
          </div>
        </div>

        <button
          className="button button-primary"
          onClick={() => loadData(true)}
          disabled={loading}
          style={{ marginTop: 8 }}
        >
          {loading ? "Fetching…" : "🔄 Fetch Live Data Now"}
        </button>

        <div className="status-text">{status}</div>
      </div>

      {/* MARKET SNAPSHOT */}
      <div className="card">
        <div className="card-header" style={{ marginBottom: 6 }}>
          <div className="card-title">📊 Market Snapshot</div>
          <div className="card-subtitle">
            ATM Strike: {atmStrike ?? "-"} • Trend: {trendLabel}
          </div>
        </div>

        <div className="grid grid-3">
          <div className="metric">
            <div className="metric-label">Spot</div>
            <div className="metric-value metric-neutral">
              {spot != null ? spot.toFixed(2) : "-"}
            </div>
          </div>
          <div className="metric">
            <div className="metric-label">Max Pain</div>
            <div className="metric-value metric-neutral">
              {maxPain != null ? maxPain.toFixed(0) : "-"}
            </div>
          </div>
          <div className="metric">
            <div className="metric-label">PCR</div>
            <div
              className={
                "metric-value " +
                (pcr != null
                  ? pcr > 1.05
                    ? "metric-bear"
                    : pcr < 0.9
                    ? "metric-bull"
                    : "metric-neutral"
                  : "metric-neutral")
              }
            >
              {pcr != null ? pcr.toFixed(2) : "-"}
            </div>
          </div>
        </div>

        <div className="badge-row">
          <div className="badge">
            <span
              className={
                "badge-dot " +
                (spot != null && maxPain != null
                  ? spot > maxPain
                    ? "dot-bear"
                    : "dot-bull"
                  : "dot-neutral")
              }
            ></span>
            <span>Max Pain Bias</span>
          </div>
          <div className="badge">
            <span
              className={
                "badge-dot " +
                (pcr != null
                  ? pcr > 1.05
                    ? "dot-bear"
                    : pcr < 0.9
                    ? "dot-bull"
                    : "dot-neutral"
                  : "dot-neutral")
              }
            ></span>
            <span>PCR Bias</span>
          </div>
        </div>
      </div>

      {/* BUILD-UP (ATM ±1/2) */}
      <div className="card">
        <div className="card-header" style={{ marginBottom: 4 }}>
          <div className="card-title">📈 Build-up (ATM ±1 / ±2 strikes)</div>
          <div className="card-subtitle">
            Compact CE/PE structure around ATM (Intraday map).
          </div>
        </div>

        <div>
          <div className="field-label">CE Side</div>
          <div className="pills-row">
            {ceNear.map((r) => {
              const b = r.build;
              const cls =
                b === "Long Build-up"
                  ? "pill pill-bull"
                  : b === "Short Build-up"
                  ? "pill pill-bear"
                  : "pill pill-mixed";
              return (
                <div key={`${r.strike}-CE`} className={cls}>
                  <span>{r.strike} CE</span>
                  <span>• {b}</span>
                </div>
              );
            })}
          </div>
        </div>

        <div style={{ marginTop: 8 }}>
          <div className="field-label">PE Side</div>
          <div className="pills-row">
            {peNear.map((r) => {
              const b = r.build;
              const cls =
                b === "Long Build-up"
                  ? "pill pill-bear"
                  : b === "Short Build-up"
                  ? "pill pill-bull"
                  : "pill pill-mixed";
              return (
                <div key={`${r.strike}-PE`} className={cls}>
                  <span>{r.strike} PE</span>
                  <span>• {b}</span>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* 🔵 OI HEATMAP (ATM ±10) */}
      <div className="card">
        <div className="card-header" style={{ marginBottom: 4 }}>
          <div className="card-title">🔵 CE/PE OI Heatmap (ATM ±10 strikes)</div>
          <div className="card-subtitle">
            Dhan + MarketPulse hybrid view of option-flow & OI walls.
          </div>
        </div>

        <div className="heatmap-header">
          <div className="heatmap-col-strike">Strike</div>
          <div className="heatmap-col-ce">CE OI / ΔOI</div>
          <div className="heatmap-col-ce-build">CE Build-up</div>
          <div className="heatmap-col-pe-build">PE Build-up</div>
          <div className="heatmap-col-pe">PE OI / ΔOI</div>
        </div>

        {heatmapRows.map((r) => {
          const ceWidth = (r.ceOi / maxCeOi) * 100;
          const peWidth = (r.peOi / maxPeOi) * 100;

          const ceDeltaClass =
            r.ceOiCh > 0
              ? "heatmap-delta heatmap-delta-up"
              : r.ceOiCh < 0
              ? "heatmap-delta heatmap-delta-down"
              : "heatmap-delta heatmap-delta-flat";

          const peDeltaClass =
            r.peOiCh > 0
              ? "heatmap-delta heatmap-delta-up"
              : r.peOiCh < 0
              ? "heatmap-delta heatmap-delta-down"
              : "heatmap-delta heatmap-delta-flat";

          const ceBuildClass =
            r.ceBuild === "Long Build-up"
              ? "heatmap-build heatmap-build-bull"
              : r.ceBuild === "Short Build-up"
              ? "heatmap-build heatmap-build-bear"
              : "heatmap-build heatmap-build-mixed";

          const peBuildClass =
            r.peBuild === "Long Build-up"
              ? "heatmap-build heatmap-build-bear"
              : r.peBuild === "Short Build-up"
              ? "heatmap-build heatmap-build-bull"
              : "heatmap-build heatmap-build-mixed";

          return (
            <div key={r.strike} className="heatmap-row">
              <div className="heatmap-strike">
                <span>{r.strike}</span>
                {atmStrike === r.strike && (
                  <span className="heatmap-tag-atm">ATM</span>
                )}
              </div>

              {/* CE side */}
              <div className="heatmap-bars">
                <div
                  className="heatmap-bar-ce"
                  style={{ width: `${Math.max(5, ceWidth)}%` }}
                ></div>
                <div className="heatmap-oi-text">
                  {r.ceOi ? `${(r.ceOi / 1000).toFixed(1)}k` : "-"}
                </div>
                <div className={ceDeltaClass}>
                  {r.ceOiCh > 0
                    ? `▲${(r.ceOiCh / 1000).toFixed(1)}k`
                    : r.ceOiCh < 0
                    ? `▼${Math.abs(r.ceOiCh / 1000).toFixed(1)}k`
                    : "—"}
                </div>
              </div>

              {/* CE build */}
              <div className={ceBuildClass}>{r.ceBuild}</div>

              {/* PE build */}
              <div className={peBuildClass}>{r.peBuild}</div>

              {/* PE side */}
              <div className="heatmap-bars">
                <div
                  className="heatmap-bar-pe"
                  style={{ width: `${Math.max(5, peWidth)}%` }}
                ></div>
                <div className="heatmap-oi-text">
                  {r.peOi ? `${(r.peOi / 1000).toFixed(1)}k` : "-"}
                </div>
                <div className={peDeltaClass}>
                  {r.peOiCh > 0
                    ? `▲${(r.peOiCh / 1000).toFixed(1)}k`
                    : r.peOiCh < 0
                    ? `▼${Math.abs(r.peOiCh / 1000).toFixed(1)}k`
                    : "—"}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* FINAL SIGNAL */}
      <div className="card">
        <div className="card-header" style={{ marginBottom: 6 }}>
          <div className="card-title">🎯 Final Signal</div>
          <div className="card-subtitle">
            {mode === "SCALPER"
              ? "Scalper Mode: fast intraday CE/PE scalp using OI spikes + PCR + Max Pain."
              : mode === "SAFE"
              ? "Safe Trader: trend-following, higher confidence, stricter filters."
              : "Pro / MarketPulse: flow-based, stricter logic, option-heatmap bias."}
          </div>
        </div>

        <div>
          <div
            className={
              "signal-main " +
              (signal?.side === "CE"
                ? "signal-bull"
                : signal?.side === "PE"
                ? "signal-bear"
                : "signal-wait")
            }
          >
            {signal
              ? signal.side === "CE"
                ? "BUY CE"
                : signal.side === "PE"
                ? "BUY PE"
                : "WAIT / NO TRADE"
              : "Waiting for data…"}
          </div>
          <div className="signal-meta">
            {signal
              ? `Confidence: ${signal.confidence}% • CE Score: ${signal.cePct}% • PE Score: ${signal.pePct}%`
              : ""}
          </div>
        </div>

        <ul className="reasons">
          {signal?.reasons.map((r, idx) => (
            <li key={idx}>{r}</li>
          ))}
        </ul>
      </div>
    </div>
  );
}
