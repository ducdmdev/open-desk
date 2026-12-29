import { useCallback, useLayoutEffect, useRef } from 'react';
import { type Location, useLocation, useNavigation } from 'react-router';

type Where = Pick<Location, 'pathname' | 'search'>;

const address = ({ pathname, search }: Where) => `${pathname}${search}`;

const ANYWHERE = () => '';

export function useStillShown() {
  return useStillHere(ANYWHERE);
}

export function useStillHere(place: (where: Where) => string = address) {
  const shown = useLocation();
  const heading = useNavigation().location;
  const latest = useRef('');
  latest.current = place(heading ?? shown);
  const left = useRef(false);

  useLayoutEffect(() => {
    left.current = false;
    return () => {
      left.current = true;
    };
  }, []);

  return useCallback(() => {
    const from = latest.current;
    return () => !left.current && latest.current === from;
  }, []);
}
