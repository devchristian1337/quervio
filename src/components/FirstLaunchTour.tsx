import { useEffect } from "react";
import { Tour, useTour, type TourStep } from "@/components/ui/product-tour";
import { useConnections } from "@/stores/connections";

const STEPS: TourStep[] = [
  {
    title: "Welcome to Quervio",
    content: "A quick tour of the workspace.",
    placement: "center",
  },
  {
    target: '[data-tour="new-connection"]',
    title: "Add your first SQL Server",
    content: "Or import your servers from SSMS with the button next to it.",
    placement: "bottom",
  },
  {
    target: "[data-explorer]",
    title: "Explore your databases",
    content: "Select a server or database, then New query.",
  },
  {
    target: '[data-tour="query-area"]',
    title: "Write and run queries",
    content: "Execute runs the selection, or the whole script. Each tab has its own session.",
    placement: "center",
  },
  {
    target: '[data-tour="command-search"]',
    title: "Find a command quickly",
    content: "Actions, tools, open tabs and connections.",
    placement: "bottom",
  },
  {
    target: '[data-tour="tools"]',
    title: "Your management tools",
    content: "Monitoring, designers, backup, security and more.",
    placement: "bottom",
  },
  {
    target: '[data-tour="settings"]',
    title: "Make Quervio your own",
    content: "Theme, editor and keyboard shortcuts.",
    placement: "top",
  },
];

export function FirstLaunchTour() {
  const loaded = useConnections((s) => s.loaded);
  const { open, setOpen, index, setIndex, start, seen, markSeen } = useTour("quervio.tour.seen");
  useEffect(() => {
    if (!loaded || seen()) return;
    // Wait for the first layout and leave any startup modal in control.
    let timer: number;
    const begin = () => {
      if (document.querySelector('[role="dialog"]')) {
        timer = window.setTimeout(begin, 200);
      } else start();
    };
    timer = window.setTimeout(begin, 450);
    return () => window.clearTimeout(timer);
  }, [loaded, seen, start]);

  return <Tour steps={STEPS} open={open} onOpenChange={setOpen} index={index} onIndexChange={setIndex} onFinish={markSeen} onSkip={markSeen} />;
}
