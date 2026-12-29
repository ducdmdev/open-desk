import { createContext, type ReactNode, useCallback, useContext, useLayoutEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';

type PanelClaim = { band: boolean; text: boolean; foot: boolean };

type PanelPlace = {
  textSlot: HTMLElement | null;
  footSlot: HTMLElement | null;
  claim: (claim: PanelClaim) => () => void;
};

const PanelContext = createContext<PanelPlace | null>(null);

export const PanelProvider = PanelContext.Provider;

export function usePanelPlace() {
  const [textSlot, setTextSlot] = useState<HTMLElement | null>(null);
  const [footSlot, setFootSlot] = useState<HTMLElement | null>(null);
  const [claims, setClaims] = useState<readonly PanelClaim[]>([]);
  const claim = useCallback((next: PanelClaim) => {
    setClaims((current) => [...current, next]);
    return () => setClaims((current) => current.filter((entry) => entry !== next));
  }, []);
  const place = useMemo((): PanelPlace => ({ textSlot, footSlot, claim }), [textSlot, footSlot, claim]);
  return {
    place,
    setTextSlot,
    setFootSlot,
    band: claims.some((entry) => entry.band),
    written: claims.some((entry) => entry.text),
    footed: claims.some((entry) => entry.foot),
  };
}

export function Panel({ children, band = false, foot }: { children?: ReactNode; band?: boolean; foot?: ReactNode }) {
  const place = useContext(PanelContext);
  const claim = place?.claim;
  const written = children !== undefined && children !== null && children !== false;
  const footed = foot !== undefined;
  useLayoutEffect(() => claim?.({ band, text: written, foot: footed }), [claim, band, written, footed]);
  if (place === null) {
    return (
      <>
        {children}
        {foot}
      </>
    );
  }
  return (
    <>
      {place.textSlot === null ? null : createPortal(children, place.textSlot)}
      {foot === undefined || place.footSlot === null ? null : createPortal(foot, place.footSlot)}
    </>
  );
}
