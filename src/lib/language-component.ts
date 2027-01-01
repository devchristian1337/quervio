// Whether SQL Tools Service is installed, and the offer to download it the
// first time the editor could have used it.
import { toast } from "@/components/ui/basic-toast";
import { management } from "@/lib/management-api";
import { languageOfferWanted, useComponents } from "@/stores/components";

let component: { checked: number; available: boolean } | null = null;
let offered = false;

/** Asks again at the next request, after an installation. */
export function resetLanguageComponent() {
  component = null;
}

export async function languageAvailable(): Promise<boolean> {
  if (!component || Date.now() - component.checked > 5000) {
    const list = await management.dependencies();
    component = {
      checked: Date.now(),
      available: list.some((d) => d.name === "SQL Tools Service" && d.available),
    };
  }
  if (!component.available) offerLanguageService();
  return component.available;
}

/** Once per start, and not in a dialog: it would take the keys being typed. */
function offerLanguageService() {
  if (offered || !languageOfferWanted()) return;
  offered = true;
  toast.info("IntelliSense needs SQL Tools Service", {
    description: "A free download from Microsoft, about 90 MB.",
    action: { label: "Details…", onClick: () => useComponents.getState().setLanguageOpen(true) },
  });
}
