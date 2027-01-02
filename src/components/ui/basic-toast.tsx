// Notifications, on Ark UI's toaster (after its basic and typed toast demos).
// They stack in the bottom-right corner and spread out on hover. Call them
// as the app always has: toast.success("Saved", { description: path }).
//
// Colours come from the theme, not the demo's tinted cards: red, amber and
// green belong to the Environments (src/lib/environment.ts), so only an
// error takes a colour, the theme's destructive red, on its icon.
import type { ReactNode } from "react";
import { Toast, Toaster as ArkToaster, createToaster } from "@ark-ui/react/toast";
import { Portal } from "@ark-ui/react/portal";
import { CircleCheck, Info, OctagonX, TriangleAlert, X } from "lucide-react";

export const toaster = createToaster({
  placement: "bottom-end",
  gap: 16,
  overlap: true,
  max: 5,
});

type ToastType = "success" | "error" | "warning" | "info";

interface ToastOptions {
  description?: ReactNode;
  /** One button in the toast, such as Undo after a reset. */
  action?: { label: string; onClick: () => void };
  /** Stays until closed: for what the user must not miss. */
  sticky?: boolean;
}

// Success toasts close after two seconds, too soon to reach their button.
const ACTION_DURATION = 10_000;

const show = (type: ToastType) => (title: string, options: ToastOptions = {}) =>
  toaster.create({
    title,
    description: options.description,
    action: options.action,
    type,
    ...(options.action && { duration: ACTION_DURATION }),
    ...(options.sticky && { duration: Infinity }),
  });

/** Shows a notification: toast.success, toast.error, toast.warning or toast.info. */
export const toast = {
  success: show("success"),
  error: show("error"),
  warning: show("warning"),
  info: show("info"),
};

const ICONS: Record<ToastType, { icon: typeof Info; className: string }> = {
  success: { icon: CircleCheck, className: "text-primary" },
  error: { icon: OctagonX, className: "text-destructive" },
  warning: { icon: TriangleAlert, className: "text-foreground" },
  info: { icon: Info, className: "text-muted-foreground" },
};

/** Renders the notifications; mounted once, in App. */
export function Toaster() {
  return (
    <Portal>
      <ArkToaster toaster={toaster}>
        {(toast) => {
          const { icon: Icon, className } = ICONS[(toast.type as ToastType) ?? "info"] ?? ICONS.info;
          return (
            <Toast.Root className="relative h-(--height) w-96 max-w-[calc(100vw-2rem)] translate-x-(--x) translate-y-(--y) scale-(--scale) rounded-lg border bg-popover p-4 pr-10 text-popover-foreground opacity-(--opacity) shadow-lg transition-all duration-350 ease-[cubic-bezier(0.22,1,0.36,1)] will-change-transform wrap-anywhere z-(--z-index) motion-reduce:transition-none">
              <div className="flex items-start gap-3">
                <Icon className={`mt-0.5 size-4 shrink-0 ${className}`} />
                <div className="min-w-0 flex-1">
                  <Toast.Title className="text-sm font-medium">{toast.title}</Toast.Title>
                  {toast.description && (
                    <Toast.Description className="mt-1 text-sm text-muted-foreground select-text">
                      {toast.description}
                    </Toast.Description>
                  )}
                  {toast.action && (
                    <Toast.ActionTrigger className="mt-2 -ml-1.5 rounded px-1.5 py-0.5 text-sm font-medium text-foreground transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
                      {toast.action.label}
                    </Toast.ActionTrigger>
                  )}
                </div>
              </div>
              <Toast.CloseTrigger
                aria-label="Dismiss"
                className="absolute top-3 right-3 rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <X className="size-3" />
              </Toast.CloseTrigger>
            </Toast.Root>
          );
        }}
      </ArkToaster>
    </Portal>
  );
}
