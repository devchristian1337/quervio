import { useEffect, useState, type ComponentType, type ReactNode } from "react";

/**
 * A component whose code loads when it is first shown, or before with
 * `preload`. In place of React's lazy and Suspense: once a Suspense fallback
 * is on screen React keeps it there for 300 ms, however soon the code is in,
 * and it shows it even for code already loaded. Here the component replaces
 * `fallback` as soon as it can, and with its code in it draws at once.
 *
 * A failed load throws to the nearest ErrorBoundary, whose "Try again" loads
 * once more.
 */
export function loadable<Props extends object>(load: () => Promise<ComponentType<Props>>, fallback: ReactNode) {
  let Loaded: ComponentType<Props> | null = null;
  let loading: Promise<void> | null = null;
  const preload = () =>
    (loading ??= load().then(
      (component) => {
        Loaded = component;
      },
      (error) => {
        loading = null;
        throw error;
      },
    ));

  function Loadable(props: Props) {
    const [failure, setFailure] = useState<{ error: unknown } | null>(null);
    const [, setReady] = useState(Loaded !== null);
    useEffect(() => {
      if (Loaded) {
        // It may have come in between the render and this effect.
        setReady(true);
        return;
      }
      let live = true;
      preload().then(
        () => live && setReady(true),
        (error: unknown) => live && setFailure({ error }),
      );
      return () => {
        live = false;
      };
    }, []);
    if (failure) throw failure.error;
    return Loaded ? <Loaded {...props} /> : fallback;
  }
  return Object.assign(Loadable, { preload });
}
