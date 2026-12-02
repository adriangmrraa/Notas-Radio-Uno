/**
 * BroadcastClip.tsx — clip vertical premium desde footage real de la
 * transmisión (port del sistema "Dante Clip" a props genéricas).
 *
 * Estructura (mismo modelo que el pipeline de clips editoriales):
 *   - footage del clip SIEMPRE visible (el video ya viene cortado a la
 *     ventana del momento — `videoFile` es ese MP4, con su audio).
 *   - escenas cíclicas speaker/gfx/still con cámara push por beat.
 *   - captions karaoke palabra a palabra (cues con t0/t1 por palabra).
 *   - intro cinético con el hook (~introSec) + SFX en los impactos.
 *   - nameplate, logo y outro de branding.
 *
 * `style`:
 *   - "dante"  → fiel al sistema original: blur backdrop, speaker
 *     full-bleed, gfx texturizado, captions arriba-centro, intro A.
 *   - "pulse"  → variante: captions en lower-third, intro cinético (B),
 *     gfx más agresivo (grid + diagonales), nameplate abajo.
 */

import React from "react";
import {
  AbsoluteFill,
  Audio,
  Img,
  Sequence,
  Video,
  interpolate,
  spring,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import { loadFont as loadSpace } from "@remotion/google-fonts/SpaceGrotesk";
import { loadFont as loadSora } from "@remotion/google-fonts/Sora";

const { fontFamily: spaceFont } = loadSpace("normal", { weights: ["500", "600", "700"] });
const { fontFamily: soraFont } = loadSora("normal", { weights: ["400", "600", "700"] });

// staticFile del MP4 del clip — lo setea la raíz y lo leen las capas de
// footage (BlurBg / SpeakerCard / IntroOverlay) por contexto.
const VideoFileCtx = React.createContext("");
const useVideoFile = () => React.useContext(VideoFileCtx);

const FPS = 30;
const sec = (s: number) => Math.round(s * FPS);
const clampOpts = { extrapolateLeft: "clamp" as const, extrapolateRight: "clamp" as const };

// ─── Spec (lo genera clipBroadcastService en el server) ─────────────────────

export interface BroadcastWord {
  w: string;
  t0: number;
  t1: number;
}

export interface BroadcastCue {
  t0: number;
  t1: number;
  words: BroadcastWord[];
}

export type BroadcastSceneMode = "speaker" | "gfx" | "still";

export interface BroadcastScene {
  t0: number;
  t1: number;
  mode: BroadcastSceneMode;
  /** 0 stacked lines | 1 quote card | 2 keyword focus */
  cardStyle: number;
  overlay: string;
  keyword: string;
  /** staticFile path del still (sólo mode='still'); "" = reusar video. */
  still: string;
}

export interface BroadcastSfx {
  at: number;
  file: string;
  vol: number;
}

export type BroadcastStyle = "dante" | "pulse";

export interface BroadcastClipProps {
  /** staticFile del MP4 del clip (vertical, con audio, ya cortado). */
  videoFile: string;
  /** staticFile del logo del tenant (opcional). */
  logoFile?: string;
  speaker: string;
  programName: string;
  platformName: string;
  accentColor: string;
  /** Texto cinético del intro (hook del momento). */
  hook: string;
  /** Segundos de intro encadenada antes del cuerpo. */
  introSec: number;
  cues: BroadcastCue[];
  scenes: BroadcastScene[];
  sfx: BroadcastSfx[];
  style: BroadcastStyle;
  durationInSeconds: number;
}

const DEFAULT_PROPS: BroadcastClipProps = {
  videoFile: "",
  logoFile: "",
  speaker: "Programa",
  programName: "Programa",
  platformName: "PeriodistApp",
  accentColor: "#3DADE3",
  hook: "ESTO LO CAMBIÓ TODO",
  introSec: 4,
  cues: [],
  scenes: [],
  sfx: [],
  style: "dante",
  durationInSeconds: 30,
};

// ─── Paleta derivada del accent + estilo ────────────────────────────────────

function hexToRgb(hex: string): [number, number, number] {
  const m = hex.replace("#", "");
  const v = m.length === 3 ? m.split("").map((c) => c + c).join("") : m;
  const n = parseInt(v, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function mix(hex: string, target: [number, number, number], t: number): string {
  const [r, g, b] = hexToRgb(hex);
  const c = (a: number, d: number) =>
    Math.round(a + (d - a) * t)
      .toString(16)
      .padStart(2, "0");
  return `#${c(r, target[0])}${c(g, target[1])}${c(b, target[2])}`;
}

interface Palette {
  void: string;
  navy0: string;
  navy1: string;
  navy2: string;
  accent: string;
  accentSoft: string;
  accentDim: string;
  w: string;
  w70: string;
  w40: string;
}

function paletteFor(accent: string, style: BroadcastStyle): Palette {
  if (style === "pulse") {
    // Variante más contrastada: fondo neutro, accent puro + violeta de apoyo.
    return {
      void: "#07070B",
      navy0: "#0B0B12",
      navy1: "#12121C",
      navy2: "#1B1B2A",
      accent,
      accentSoft: mix(accent, [255, 255, 255], 0.45),
      accentDim: `${accent}40`,
      w: "#FFFFFF",
      w70: "rgba(255,255,255,0.72)",
      w40: "rgba(255,255,255,0.42)",
    };
  }
  // "dante": navy institucional + accent (celeste por defecto).
  return {
    void: "#04101F",
    navy0: "#04101F",
    navy1: "#0A1E38",
    navy2: "#12335E",
    accent,
    accentSoft: mix(accent, [255, 255, 255], 0.35),
    accentDim: `${accent}40`,
    w: "#FFFFFF",
    w70: "rgba(255,255,255,0.7)",
    w40: "rgba(255,255,255,0.4)",
  };
}

const clean = (w: string) =>
  w.trim().replace(/^[¿¡"“(\[]+|[.,!?…:;"””)\]]+$/g, "");

// ─── Atoms de motion (port de FutureVideoSystem, autocontenidos) ────────────

const Particles: React.FC<{ frame: number; count?: number; color: string }> = ({
  frame,
  count = 16,
  color,
}) => {
  const pts = React.useMemo(
    () =>
      Array.from({ length: count }, (_, i) => ({
        x: ((i * 137.5) % 100) / 100,
        y: ((i * 61.8) % 100) / 100,
        s: 1 + ((i * 7) % 3),
        v: 0.15 + ((i * 13) % 10) / 40,
      })),
    [count],
  );
  return (
    <AbsoluteFill style={{ zIndex: 1, overflow: "hidden", pointerEvents: "none" }}>
      {pts.map((p, i) => {
        const y = (((p.y - frame * p.v * 0.001) % 1) + 1) % 1;
        return (
          <div
            key={i}
            style={{
              position: "absolute",
              left: `${p.x * 100}%`,
              top: `${y * 100}%`,
              width: p.s,
              height: p.s,
              borderRadius: "50%",
              background: color,
              opacity: 0.22,
            }}
          />
        );
      })}
    </AbsoluteFill>
  );
};

const FilmGrain: React.FC<{ frame: number; opacity?: number }> = ({
  frame,
  opacity = 0.035,
}) => (
  <AbsoluteFill
    style={{
      zIndex: 60,
      pointerEvents: "none",
      opacity,
      backgroundImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='300' height='300'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.75' numOctaves='4' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='300' height='300' filter='url(%23n)'/%3E%3C/svg%3E")`,
      backgroundPosition: `${(frame * 17) % 200}px ${(frame * 37) % 200}px`,
    }}
  />
);

const Scanlines: React.FC<{ frame: number; opacity?: number }> = ({
  frame,
  opacity = 0.05,
}) => (
  <AbsoluteFill
    style={{
      zIndex: 59,
      pointerEvents: "none",
      opacity,
      backgroundImage:
        "repeating-linear-gradient(0deg, rgba(255,255,255,0.5) 0px, rgba(255,255,255,0.5) 1px, transparent 1px, transparent 4px)",
      backgroundPositionY: `${frame % 4}px`,
    }}
  />
);

const EnergyLine: React.FC<{ frame: number; trigger: number; top?: string; color: string }> = ({
  frame,
  trigger,
  top = "52%",
  color,
}) => {
  const rel = frame - trigger;
  if (rel < 0 || rel > 22) return null;
  const o = interpolate(rel, [0, 4, 22], [0, 0.9, 0], clampOpts);
  const w = interpolate(rel, [0, 22], [10, 100], clampOpts);
  return (
    <div
      style={{
        position: "absolute",
        top,
        left: "50%",
        width: `${w}%`,
        height: 3,
        transform: "translateX(-50%)",
        background: `linear-gradient(90deg, transparent, ${color}, transparent)`,
        boxShadow: `0 0 24px ${color}`,
        opacity: o,
        zIndex: 35,
      }}
    />
  );
};

// ─── Fondos y tarjetas de escena ────────────────────────────────────────────

/** Blur del footage como backdrop vivo detrás de las escenas gfx/still. */
const BlurBg: React.FC<{ pal: Palette; style: BroadcastStyle }> = ({ pal, style }) => {
  const videoFile = useVideoFile();
  return (
  <AbsoluteFill style={{ zIndex: 0, overflow: "hidden", backgroundColor: pal.navy0 }}>
    <Video
      src={staticFile(videoFile)}
      muted
      style={{
        width: "100%",
        height: "100%",
        objectFit: "cover",
        transform: "scale(1.1)",
        filter: "brightness(0.42) saturate(1.15)",
      }}
    />
    <AbsoluteFill
      style={{
        background:
          style === "pulse"
            ? `linear-gradient(180deg, ${pal.navy0}DD 0%, ${pal.navy1}99 50%, ${pal.navy0}EE 100%)`
            : `linear-gradient(180deg, ${pal.navy0}CC 0%, ${pal.navy1}88 45%, ${pal.navy0}DD 100%)`,
      }}
    />
  </AbsoluteFill>
  );
};

const SpeakerCard: React.FC<{
  f: number;
  sceneT0: number;
  pal: Palette;
  speaker: string;
  compact?: boolean;
}> = ({ f, sceneT0, pal, speaker, compact }) => {
  const { fps } = useVideoConfig();
  const videoFile = useVideoFile();
  const rel = Math.max(0, f - sec(sceneT0));
  const pop = spring({ frame: rel, fps, config: { damping: 16, mass: 0.8, stiffness: 260 } });
  const scale = interpolate(pop, [0, 1], [1.09, 1]) * (1 + rel * 0.0004);
  const [first, ...rest] = speaker.split(" ");
  return (
    <AbsoluteFill style={{ zIndex: 3, background: pal.navy0 }}>
      <Video
        src={staticFile(videoFile)}
        muted
        style={{
          width: "100%",
          height: "100%",
          objectFit: "cover",
          transform: `scale(${scale})`,
        }}
      />
      <AbsoluteFill
        style={{
          background: `linear-gradient(180deg, ${pal.navy0}55 0%, transparent 34%, transparent 52%, ${pal.navy0}B3 74%, ${pal.navy0}F0 100%)`,
        }}
      />
      {!compact && (
        <div
          style={{
            position: "absolute",
            left: 56,
            top: 168,
            padding: "8px 22px 9px",
            background: "rgba(4,16,31,0.55)",
            borderRadius: 999,
            border: `1px solid ${pal.accentDim}`,
            fontFamily: soraFont,
            fontWeight: 700,
            fontSize: 24,
            letterSpacing: 3,
            color: pal.w,
            textTransform: "uppercase",
          }}
        >
          {first} <span style={{ color: pal.accent }}>{rest.join(" ")}</span>
        </div>
      )}
    </AbsoluteFill>
  );
};

const StillCard: React.FC<{ f: number; t0: number; file: string; pal: Palette }> = ({
  f,
  t0,
  file,
  pal,
}) => {
  const { fps } = useVideoConfig();
  const rel = Math.max(0, f - sec(t0));
  const pop = spring({ frame: rel, fps, config: { damping: 16, mass: 0.8, stiffness: 260 } });
  const zoom = 1 + rel * 0.0016;
  return (
    <AbsoluteFill style={{ zIndex: 3, background: pal.navy0, opacity: pop }}>
      <Img
        src={staticFile(file)}
        style={{
          width: "100%",
          height: "100%",
          objectFit: "cover",
          transform: `scale(${interpolate(pop, [0, 1], [1.12, 1]) * zoom})`,
          filter: "contrast(1.06) saturate(1.05)",
        }}
      />
      <AbsoluteFill
        style={{
          background: `linear-gradient(180deg, ${pal.navy0}55 0%, transparent 34%, transparent 52%, ${pal.navy0}B3 74%, ${pal.navy0}F0 100%)`,
        }}
      />
    </AbsoluteFill>
  );
};

const KeywordPill: React.FC<{ f: number; t0: number; text: string; pal: Palette }> = ({
  f,
  t0,
  text,
  pal,
}) => {
  const { fps } = useVideoConfig();
  const rel = Math.max(0, f - sec(t0) - 4);
  if (rel <= 0 || !text) return null;
  const pop = spring({ frame: rel, fps, config: { damping: 12, mass: 0.7, stiffness: 320 } });
  return (
    <div
      style={{
        position: "absolute",
        top: 230,
        left: "50%",
        transform: `translate(-50%,-50%) scale(${interpolate(pop, [0, 1], [1.6, 1])})`,
        opacity: pop,
        padding: "16px 42px",
        borderRadius: 999,
        background: `linear-gradient(135deg, ${pal.accent}26, ${pal.accent}0D)`,
        border: `2px solid ${pal.accent}`,
        fontFamily: spaceFont,
        fontWeight: 900,
        fontSize: 54,
        letterSpacing: 2,
        color: pal.accentSoft,
        textTransform: "uppercase",
        textShadow: `0 0 30px ${pal.accentDim}`,
        zIndex: 4,
        whiteSpace: "nowrap",
      }}
    >
      {text}
    </div>
  );
};

const GfxBg: React.FC<{ f: number; seed: number; pal: Palette; pulse: boolean }> = ({
  f,
  seed,
  pal,
  pulse,
}) => {
  const drift = (f * 0.35 + seed * 137) % 1200;
  const sweep = interpolate((f + seed * 61) % 150, [0, 60, 150], [-1400, 1400, 1400]);
  return (
    <AbsoluteFill style={{ zIndex: 1 }}>
      <AbsoluteFill
        style={{
          background: pulse
            ? `radial-gradient(120% 80% at 50% 20%, ${pal.navy2} 0%, ${pal.navy1} 45%, ${pal.navy0} 100%)`
            : `radial-gradient(140% 90% at 50% ${22 + Math.sin(f * 0.02 + seed) * 8}%, ${pal.navy2}F2 0%, ${pal.navy1}F5 42%, ${pal.navy0}FA 100%)`,
        }}
      />
      <AbsoluteFill
        style={{
          backgroundImage: `radial-gradient(${pulse ? "rgba(255,255,255,0.10)" : pal.accentSoft + "29"} 1.6px, transparent 1.7px)`,
          backgroundSize: "46px 46px",
          backgroundPosition: `${drift * 0.3}px ${-drift * 0.18}px`,
          opacity: 0.5,
        }}
      />
      {pulse && (
        <AbsoluteFill
          style={{
            backgroundImage: `repeating-linear-gradient(115deg, transparent 0 90px, ${pal.accent}10 90px 92px)`,
            opacity: 0.5,
          }}
        />
      )}
      <div
        style={{
          position: "absolute",
          top: 0,
          bottom: 0,
          left: sweep,
          width: 700,
          background: `linear-gradient(90deg, transparent, ${pal.accentSoft}12, transparent)`,
          transform: "skewX(-14deg)",
        }}
      />
      <div
        style={{
          position: "absolute",
          width: 230,
          height: 230,
          right: seed % 2 === 0 ? 110 : 80,
          top: seed % 2 === 0 ? 120 : 1480,
          borderRadius: "50%",
          border: `2px solid ${pal.accentDim}`,
          boxShadow: `0 0 60px ${pal.accentDim}, inset 0 0 40px ${pal.accentDim}`,
          transform: `rotate(${f * 0.4 + seed * 30}deg)`,
        }}
      />
      <div
        style={{
          position: "absolute",
          width: 140,
          height: 140,
          left: seed % 2 === 0 ? 790 : 80,
          top: seed % 2 === 0 ? 150 : 1360,
          borderRadius: 24,
          background: `linear-gradient(135deg, ${pal.accent}33, ${pal.navy2}11)`,
          border: `1.5px solid ${pal.accentDim}`,
          transform: `rotate(${-(f * 0.3 + seed * 20)}deg)`,
        }}
      />
    </AbsoluteFill>
  );
};

const GfxOverlay: React.FC<{
  f: number;
  scene: BroadcastScene;
  speaker: string;
  pal: Palette;
}> = ({ f, scene, speaker, pal }) => {
  const { fps } = useVideoConfig();
  const t0f = sec(scene.t0);
  const rel = f - t0f;
  if (rel < 0) return null;
  const words = scene.overlay.split(" ").filter(Boolean);
  const kw = clean(scene.keyword).toUpperCase();

  const eyebrow = (
    <div
      style={{
        position: "absolute",
        top: 128,
        left: "50%",
        transform: "translateX(-50%)",
        display: "flex",
        alignItems: "center",
        gap: 18,
        opacity: Math.min(1, rel / 12),
        zIndex: 5,
      }}
    >
      <div style={{ width: 54, height: 2, background: `linear-gradient(90deg, transparent, ${pal.accent})` }} />
      <span
        style={{
          fontFamily: soraFont,
          fontWeight: 700,
          fontSize: 27,
          letterSpacing: 7,
          color: pal.accentSoft,
          textTransform: "uppercase",
          whiteSpace: "nowrap",
        }}
      >
        {speaker}
      </span>
      <div style={{ width: 54, height: 2, background: `linear-gradient(90deg, ${pal.accent}, transparent)` }} />
    </div>
  );

  if (scene.cardStyle === 1) {
    const pop = spring({ frame: rel, fps, config: { damping: 15, mass: 0.9, stiffness: 240 } });
    return (
      <>
        {eyebrow}
        <div
          style={{
            position: "absolute",
            top: 420,
            left: 90,
            width: 900,
            padding: "54px 56px",
            borderRadius: 28,
            background: "rgba(255,255,255,0.055)",
            border: `1.5px solid ${pal.accent}55`,
            boxShadow: "0 24px 70px rgba(0,0,0,0.4)",
            transform: `translateY(${interpolate(pop, [0, 1], [40, 0])}px)`,
            opacity: pop,
            zIndex: 4,
          }}
        >
          <div
            style={{
              position: "absolute",
              left: 0,
              top: 0,
              bottom: 0,
              width: 8,
              borderRadius: "28px 0 0 28px",
              background: `linear-gradient(180deg, ${pal.accent}, ${pal.accentSoft})`,
            }}
          />
          <div
            style={{
              fontFamily: soraFont,
              fontWeight: 700,
              fontSize: 60,
              lineHeight: 1.18,
              color: pal.w,
              textAlign: "center",
            }}
          >
            {words.map((w, i) => (
              <span key={i} style={{ color: clean(w).toUpperCase() === kw ? pal.accentSoft : pal.w }}>
                {w}{" "}
              </span>
            ))}
          </div>
        </div>
      </>
    );
  }

  if (scene.cardStyle === 2 && kw) {
    const pop = spring({ frame: rel, fps, config: { damping: 12, mass: 0.7, stiffness: 340 } });
    const rest = words.filter((w) => clean(w).toUpperCase() !== kw).join(" ");
    const kwSize = kw.length > 9 ? 130 : 185;
    return (
      <AbsoluteFill style={{ justifyContent: "center", alignItems: "center", zIndex: 4 }}>
        {eyebrow}
        <div style={{ transform: "translateY(-330px)", textAlign: "center", width: 960 }}>
          <div
            style={{
              fontFamily: spaceFont,
              fontWeight: 900,
              fontSize: kwSize,
              letterSpacing: -4,
              color: pal.accent,
              textTransform: "uppercase",
              textShadow: `0 0 44px ${pal.accentDim}, 0 0 110px ${pal.accentDim}`,
              transform: `scale(${interpolate(pop, [0, 1], [1.9, 1])})`,
              lineHeight: 1,
            }}
          >
            {kw}
          </div>
          <div
            style={{
              marginTop: 44,
              fontFamily: soraFont,
              fontWeight: 600,
              fontSize: 54,
              lineHeight: 1.25,
              color: pal.w,
              opacity: Math.min(1, rel / 10),
            }}
          >
            {rest}
          </div>
        </div>
      </AbsoluteFill>
    );
  }

  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    if ((cur + " " + w).trim().length > 14 && cur) {
      lines.push(cur.trim());
      cur = w;
    } else cur = (cur + " " + w).trim();
  }
  if (cur) lines.push(cur);
  const shown = lines.slice(0, 4);
  return (
    <AbsoluteFill style={{ justifyContent: "center", alignItems: "center", zIndex: 4 }}>
      {eyebrow}
      <div style={{ transform: "translateY(-320px)", textAlign: "center", width: 980 }}>
        {shown.map((line, i) => {
          const t = rel - i * 5;
          if (t < 0) return null;
          const pop = spring({ frame: t, fps, config: { damping: 13, mass: 0.7, stiffness: 380 } });
          const hasKw = kw && line.toUpperCase().includes(kw);
          const fs = line.length > 12 ? 88 : 108;
          return (
            <div
              key={i}
              style={{
                fontFamily: spaceFont,
                fontWeight: 900,
                fontSize: fs,
                letterSpacing: -3,
                lineHeight: 1.04,
                color: hasKw ? pal.accent : pal.w,
                textTransform: "uppercase",
                textShadow: hasKw ? `0 0 34px ${pal.accentDim}` : "0 4px 26px rgba(0,0,0,0.5)",
                transform: `scale(${interpolate(pop, [0, 1], [0.55, 1])})`,
                opacity: pop,
              }}
            >
              {line}
            </div>
          );
        })}
      </div>
    </AbsoluteFill>
  );
};

// ─── Captions karaoke ───────────────────────────────────────────────────────

const Captions: React.FC<{
  f: number;
  cues: BroadcastCue[];
  pal: Palette;
  pulse: boolean;
}> = ({ f, cues, pal, pulse }) => {
  const { fps } = useVideoConfig();
  const t = f / FPS;
  const cue = cues.find((c) => t >= c.t0 && t < c.t1) ?? null;
  if (!cue) return null;
  return (
    <div
      style={{
        position: "absolute",
        // dante: arriba-centro (como el sistema original); pulse: lower-third.
        top: pulse ? 1470 : 968,
        left: 60,
        width: 960,
        display: "flex",
        justifyContent: "center",
        zIndex: 8,
      }}
    >
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          justifyContent: "center",
          columnGap: 6,
          rowGap: 8,
          padding: "18px 34px",
          borderRadius: 24,
          background: pulse ? "rgba(7,7,11,0.55)" : "rgba(3,10,20,0.42)",
          boxShadow: "0 10px 40px rgba(0,0,0,0.35)",
          backdropFilter: "blur(6px)",
          border: pulse ? `1px solid ${pal.accentDim}` : undefined,
        }}
      >
        {cue.words.map((w, i) => {
          const active = t >= w.t0 && t < w.t1;
          const said = t >= w.t1;
          const wf = Math.max(0, f - sec(w.t0));
          const pop = spring({ frame: wf, fps, config: { damping: 11, mass: 0.55, stiffness: 420 } });
          return (
            <span
              key={i}
              style={{
                fontFamily: spaceFont,
                fontWeight: 800,
                fontSize: 56,
                letterSpacing: 0.5,
                textTransform: "uppercase",
                color: active ? pal.accent : pal.w,
                opacity: said || active ? 1 : 0.62,
                padding: "0 7px",
                transform: `translateY(${active ? interpolate(pop, [0, 1], [10, -3]) : 0}px)`,
                textShadow: active
                  ? `0 0 26px ${pal.accentDim}, 0 3px 14px rgba(0,0,0,0.6)`
                  : "0 3px 14px rgba(0,0,0,0.65)",
                display: "inline-block",
              }}
            >
              {w.w}
            </span>
          );
        })}
      </div>
    </div>
  );
};

// ─── Branding ───────────────────────────────────────────────────────────────

const Nameplate: React.FC<{ speaker: string; pal: Palette; pulse: boolean }> = ({
  speaker,
  pal,
  pulse,
}) => {
  const [first, ...rest] = speaker.split(" ");
  return (
    <div
      style={{
        position: "absolute",
        left: 56,
        // pulse: nameplate abajo-izquierda (las captions están abajo-centro).
        top: pulse ? 1390 : 168,
        padding: "8px 22px 9px",
        background: "rgba(4,16,31,0.55)",
        borderRadius: 999,
        border: `1px solid ${pal.accentDim}`,
        fontFamily: soraFont,
        fontWeight: 700,
        fontSize: 24,
        letterSpacing: 3,
        color: pal.w,
        textTransform: "uppercase",
        zIndex: 8,
      }}
    >
      {first} <span style={{ color: pal.accent }}>{rest.join(" ")}</span>
    </div>
  );
};

const LogoMark: React.FC<{ logoFile?: string; platform: string; pal: Palette; pulse: boolean }> = ({
  logoFile,
  platform,
  pal,
  pulse,
}) => {
  if (logoFile) {
    return (
      <div
        style={{
          position: "absolute",
          // dante: bajo captions (1158); pulse: arriba-derecha.
          top: pulse ? 120 : 1158,
          right: pulse ? 56 : undefined,
          left: pulse ? undefined : "50%",
          transform: pulse ? undefined : "translateX(-50%)",
          padding: "9px 18px 11px",
          borderRadius: 999,
          background: "rgba(255,255,255,0.92)",
          boxShadow: "0 6px 24px rgba(0,0,0,0.45)",
          zIndex: 8,
          display: "flex",
        }}
      >
        <Img src={staticFile(logoFile)} style={{ width: 150, display: "block" }} />
      </div>
    );
  }
  return (
    <div
      style={{
        position: "absolute",
        top: pulse ? 128 : 1158,
        right: pulse ? 56 : undefined,
        left: pulse ? undefined : "50%",
        transform: pulse ? undefined : "translateX(-50%)",
        fontFamily: spaceFont,
        fontWeight: 800,
        fontSize: 30,
        letterSpacing: 4,
        color: pal.accentSoft,
        textTransform: "uppercase",
        zIndex: 8,
        textShadow: `0 0 24px ${pal.accentDim}`,
      }}
    >
      {platform}
    </div>
  );
};

// ─── Intro cinético ─────────────────────────────────────────────────────────

const IntroOverlay: React.FC<{
  f: number;
  spec: BroadcastClipProps;
  pal: Palette;
  pulse: boolean;
}> = ({ f, spec, pal, pulse }) => {
  const { fps } = useVideoConfig();
  const videoFile = useVideoFile();
  const words = spec.hook.split(" ").filter(Boolean);

  if (pulse) {
    /* Variante pulse: kinetic wall con slide + glitch accent */;
    return (
      <AbsoluteFill style={{ zIndex: 20, background: pal.navy0 }}>
        <GfxBg f={f} seed={7} pal={pal} pulse />
        <AbsoluteFill style={{ justifyContent: "center", alignItems: "center", zIndex: 5 }}>
          <div
            style={{
              width: 950,
              display: "flex",
              flexWrap: "wrap",
              justifyContent: "center",
              columnGap: 20,
              rowGap: 4,
              transform: "translateY(-60px)",
            }}
          >
            {words.map((w, i) => {
              const t = f - i * 6;
              if (t < 0) return null;
              const pop = spring({ frame: t, fps, config: { damping: 11, mass: 0.65, stiffness: 400 } });
              const isKey = i === words.length - 1 || w.length >= 8;
              return (
                <span
                  key={i}
                  style={{
                    fontFamily: spaceFont,
                    fontWeight: 900,
                    fontSize: 96,
                    letterSpacing: -2,
                    color: isKey ? pal.accent : pal.w,
                    textTransform: "uppercase",
                    textShadow: isKey ? `0 0 34px ${pal.accentDim}` : "0 4px 26px rgba(0,0,0,0.5)",
                    transform: `translateX(${(1 - pop) * (i % 2 === 0 ? -60 : 60)}px) scale(${interpolate(pop, [0, 1], [1.7, 1])})`,
                    opacity: pop,
                    display: "inline-block",
                  }}
                >
                  {w}
                </span>
              );
            })}
          </div>
        </AbsoluteFill>
      </AbsoluteFill>
    );
  }

  /* Variante dante (A): punch-in sobre el speaker + hook sobre scrim */
  const pop = spring({ frame: f, fps, config: { damping: 13, mass: 0.9, stiffness: 200 } });
  const punch = interpolate(pop, [0, 1], [1.22, 1]);
  const shock = Math.max(0, 1 - f / 10);
  return (
    <AbsoluteFill style={{ zIndex: 20, background: pal.navy0 }}>
      <div
        style={{
          position: "absolute",
          inset: 0,
          overflow: "hidden",
          transform: `scale(${punch})`,
          transformOrigin: "center 40%",
          background: pal.navy0,
        }}
      >
        <Video
          src={staticFile(videoFile)}
          muted
          style={{ width: "100%", height: "100%", objectFit: "cover" }}
        />
        <div
          style={{
            position: "absolute",
            inset: 0,
            background: `linear-gradient(180deg, transparent 26%, ${pal.navy0}D9 78%, ${pal.navy0}F2 100%)`,
          }}
        />
      </div>
      {f < 10 && <AbsoluteFill style={{ background: pal.accent, opacity: shock * 0.28 }} />}
      <div style={{ position: "absolute", top: 1130, width: "100%", textAlign: "center" }}>
        {words.map((w, i) => {
          const t = f - 6 - i * 5;
          if (t < 0) return null;
          const wpop = spring({ frame: t, fps, config: { damping: 11, mass: 0.6, stiffness: 420 } });
          return (
            <span
              key={i}
              style={{
                display: "inline-block",
                margin: "0 10px",
                fontFamily: spaceFont,
                fontWeight: 900,
                fontSize: 82,
                letterSpacing: -2,
                color: i >= words.length - 2 ? pal.accent : pal.w,
                textTransform: "uppercase",
                textShadow: "0 6px 30px rgba(0,0,0,0.7)",
                transform: `scale(${interpolate(wpop, [0, 1], [1.8, 1])})`,
                opacity: wpop,
              }}
            >
              {w}
            </span>
          );
        })}
      </div>
    </AbsoluteFill>
  );
};

// ─── MAIN ───────────────────────────────────────────────────────────────────

export const BroadcastClip: React.FC<BroadcastClipProps> = (rawProps) => {
  const props = { ...DEFAULT_PROPS, ...rawProps };
  const frame = useCurrentFrame();
  const { durationInFrames } = useVideoConfig();
  const style = props.style === "pulse" ? "pulse" : "dante";
  const pulse = style === "pulse";
  const pal = paletteFor(props.accentColor || "#3DADE3", style);

  const introF = sec(props.introSec);
  const totalF = Math.max(1, sec(props.durationInSeconds));
  const f = Math.min(frame, totalF - 1);

  const scene = props.scenes.find((s) => f >= sec(s.t0) && f < sec(s.t1));
  const mode = scene?.mode ?? "speaker";
  const sceneIdx = scene ? props.scenes.indexOf(scene) : 0;

  const inIntro = f < introF && props.introSec > 0;

  return (
    <VideoFileCtx.Provider value={props.videoFile}>
    <AbsoluteFill style={{ backgroundColor: pal.navy0, fontFamily: soraFont }}>
      {/* Voz del clip — SIEMPRE audible (los <Video> van muted; el audio
          viaja por este <Audio> único, igual que audio-hq.mp3 en Dante). */}
      {props.videoFile ? (
        <Audio src={staticFile(props.videoFile)} volume={1} />
      ) : null}

      {/* L0: blur backdrop vivo (no tapa escenas gfx — éstas traen el suyo) */}
      {mode !== "gfx" && <BlurBg pal={pal} style={style} />}
      {mode === "gfx" && <GfxBg f={f} seed={sceneIdx} pal={pal} pulse={pulse} />}

      {/* L1: contenido de escena con push de cámara por beat */}
      {(() => {
        const camDir = sceneIdx % 2 === 0 ? 1 : -1;
        const camRel = scene ? Math.max(0, f - sec(scene.t0)) : 0;
        const camScale = 1 + camRel * 0.0011;
        const camX = camDir * camRel * 0.14;
        return (
          <div
            style={{
              position: "absolute",
              inset: 0,
              transform: `scale(${camScale}) translateX(${camX}px)`,
              transformOrigin: "center 42%",
              zIndex: 3,
            }}
          >
            {mode === "speaker" && !inIntro && (
              <SpeakerCard
                f={f}
                sceneT0={scene ? scene.t0 : 0}
                pal={pal}
                speaker={props.speaker}
              />
            )}
            {mode === "still" && scene && (
              <>
                {scene.still ? (
                  <StillCard f={f} t0={scene.t0} file={scene.still} pal={pal} />
                ) : (
                  <SpeakerCard
                    f={f}
                    sceneT0={scene.t0}
                    pal={pal}
                    speaker={props.speaker}
                    compact
                  />
                )}
                <KeywordPill f={f} t0={scene.t0} text={scene.keyword} pal={pal} />
              </>
            )}
            {mode === "gfx" && scene && (
              <GfxOverlay f={f} scene={scene} speaker={props.speaker} pal={pal} />
            )}
          </div>
        );
      })()}

      {/* L2: energy line en cada corte de escena */}
      {scene && f >= sec(scene.t0) && f < sec(scene.t0) + 22 && (
        <EnergyLine frame={f} trigger={sec(scene.t0)} color={pal.accent} />
      )}

      {/* L3: captions karaoke + nameplate + logo (ocultos durante intro) */}
      {!inIntro && <Captions f={f} cues={props.cues} pal={pal} pulse={pulse} />}
      {!inIntro && <Nameplate speaker={props.speaker} pal={pal} pulse={pulse} />}
      {!inIntro && (
        <LogoMark
          logoFile={props.logoFile || undefined}
          platform={props.platformName}
          pal={pal}
          pulse={pulse}
        />
      )}

      {/* L4: ambience */}
      <Particles frame={f} count={16} color={pal.accentSoft} />
      <Scanlines frame={f} opacity={pulse ? 0.04 : 0.05} />
      <FilmGrain frame={f} />

      {/* intro encima de todo */}
      {inIntro && <IntroOverlay f={f} spec={props} pal={pal} pulse={pulse} />}

      {/* L5: SFX — un Audio por hit en su Sequence */}
      {props.sfx.map((s, i) => (
        <Sequence key={i} from={Math.max(0, sec(s.at))}>
          <Audio src={staticFile(`sfx/${s.file}`)} volume={s.vol} />
        </Sequence>
      ))}

      {/* flash de salida suave (últimos 8 frames) */}
      {f > durationInFrames - 8 && (
        <AbsoluteFill
          style={{
            background: pal.w,
            opacity: ((f - (durationInFrames - 8)) / 8) * 0.35,
            zIndex: 55,
          }}
        />
      )}
    </AbsoluteFill>
    </VideoFileCtx.Provider>
  );
};

export { DEFAULT_PROPS as BROADCAST_CLIP_DEFAULT_PROPS };
