import React from "react";
import { Composition } from "remotion";
import { QuoteClip } from "./compositions/QuoteClip";
import { NewsClip } from "./compositions/NewsClip";
import { MomentVideo, MOMENT_VIDEO_DEFAULT_PROPS, type MomentVideoProps } from "./compositions/MomentVideo";
import { BroadcastClip, BROADCAST_CLIP_DEFAULT_PROPS, type BroadcastClipProps } from "./compositions/BroadcastClip";
import { LiveClipOverlay } from "./compositions/LiveClipOverlay";

// Remotion 4.x tipa Composition como LooseComponentType<Record<string,unknown>>
// — los componentes con props tipadas requieren este cast (patrón estándar).
type AnyComponent = React.ComponentType<Record<string, unknown>>;

const momentMetadata = ({ props }: { props: MomentVideoProps }) => ({
  durationInFrames: Math.max(60, Math.round((props.durationInSeconds || 15) * 30)),
});

const broadcastMetadata = ({ props }: { props: BroadcastClipProps }) => ({
  durationInFrames: Math.max(60, Math.round((props.durationInSeconds || 30) * 30)),
});

export const RemotionRoot: React.FC = () => {
  return (
    <>
      {/* Overlay transparente para clips del crudo (T-31, D6).
          90s max a 30fps — el clipCutter renderiza --frames=0-N según la
          duración real del clip. */}
      <Composition
        id="LiveClipOverlay"
        component={LiveClipOverlay as unknown as React.ComponentType<Record<string, unknown>>}
        durationInFrames={2700}
        fps={30}
        width={1080}
        height={1920}
        defaultProps={{
          programName: "Noticias en Vivo",
          platformName: "PeriodistApp",
          personName: "Juan Pérez",
          personRole: "Conductor",
          durationInSeconds: 30,
        }}
      />
      <Composition
        id="MomentVideoV"
        component={MomentVideo as unknown as AnyComponent}
        durationInFrames={450}
        fps={30}
        width={1080}
        height={1920}
        defaultProps={MOMENT_VIDEO_DEFAULT_PROPS}
        calculateMetadata={momentMetadata as never}
      />
      <Composition
        id="MomentVideoH"
        component={MomentVideo as unknown as AnyComponent}
        durationInFrames={450}
        fps={30}
        width={1920}
        height={1080}
        defaultProps={MOMENT_VIDEO_DEFAULT_PROPS}
        calculateMetadata={momentMetadata as never}
      />
      <Composition
        id="BroadcastClipV"
        component={BroadcastClip as unknown as AnyComponent}
        durationInFrames={900}
        fps={30}
        width={1080}
        height={1920}
        defaultProps={BROADCAST_CLIP_DEFAULT_PROPS}
        calculateMetadata={broadcastMetadata as never}
      />
      <Composition
        id="BroadcastClipH"
        component={BroadcastClip as unknown as AnyComponent}
        durationInFrames={900}
        fps={30}
        width={1920}
        height={1080}
        defaultProps={BROADCAST_CLIP_DEFAULT_PROPS}
        calculateMetadata={broadcastMetadata as never}
      />
      <Composition
        id="QuoteClip"
        component={QuoteClip as unknown as AnyComponent}
        durationInFrames={300}
        fps={30}
        width={1080}
        height={1920}
        defaultProps={{
          quoteText: "Esta es una cita de ejemplo del conductor del programa",
          speakerName: "Juan Pérez",
          speakerRole: "Conductor",
          programName: "Noticias en Vivo",
          platformName: "PeriodistApp",
          durationInSeconds: 10,
        }}
      />
      <Composition
        id="NewsClip"
        component={NewsClip as unknown as AnyComponent}
        durationInFrames={300}
        fps={30}
        width={1080}
        height={1920}
        defaultProps={{
          title: "Título de la noticia destacada del día",
          excerpt: "Extracto clave de la noticia con el contexto más relevante...",
          hookText: "ESTO CAMBIA TODO",
          programName: "Noticias en Vivo",
          platformName: "PeriodistApp",
          durationInSeconds: 10,
        }}
      />
    </>
  );
};
