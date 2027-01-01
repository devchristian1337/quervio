// The two questions about Microsoft components: their license terms, before the
// bridge first runs, and the download of SQL Tools Service for IntelliSense.
// Rendered by src/components/management/ComponentDialogs.tsx.
import { create } from "zustand";

export interface MicrosoftTerms {
  /** Names these texts: accepting sends it back. */
  id: string;
  accepted: boolean;
  texts: { title: string; text: string }[];
}

interface ComponentsState {
  terms: (MicrosoftTerms & { resolve: (accepted: boolean) => void }) | null;
  /** Resolves true once the user accepts the terms shown. */
  askTerms: (terms: MicrosoftTerms) => Promise<boolean>;
  languageOpen: boolean;
  setLanguageOpen: (open: boolean) => void;
  /** Counts the installations, for the page that lists the components. */
  installed: number;
}

let asking: Promise<boolean> | null = null;

export const useComponents = create<ComponentsState>((set) => ({
  terms: null,
  // Tabs restored together ask together: one dialog answers them all.
  askTerms: (terms) =>
    (asking ??= new Promise<boolean>((resolve) =>
      set({
        terms: {
          ...terms,
          resolve: (accepted) => {
            asking = null;
            set({ terms: null });
            resolve(accepted);
          },
        },
      }),
    )),
  languageOpen: false,
  setLanguageOpen: (languageOpen) => set({ languageOpen }),
  installed: 0,
}));

/** The release that scripts/install-sqltools.* pin, with their checksums. */
export const SQL_TOOLS_VERSION = "6.0.20261023.1";

const OFFER_KEY = "quervio.sqltools-offer.v1";

/** False once the user asked not to be offered SQL Tools Service again. */
export function languageOfferWanted(): boolean {
  try {
    return localStorage.getItem(OFFER_KEY) !== "declined";
  } catch {
    return false;
  }
}

export function declineLanguageOffer() {
  try {
    localStorage.setItem(OFFER_KEY, "declined");
  } catch {
    // Without storage the offer comes back at the next start.
  }
}
