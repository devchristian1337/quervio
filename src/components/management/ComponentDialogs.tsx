import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "@/components/ui/basic-toast";
import { errorMessage } from "@/lib/api";
import { resetLanguageComponent } from "@/lib/language-component";
import { management } from "@/lib/management-api";
import { declineLanguageOffer, SQL_TOOLS_VERSION, useComponents } from "@/stores/components";
import { Notice } from "./shared";

export function ComponentDialogs() {
  return (
    <>
      <TermsDialog />
      <LanguageDialog />
    </>
  );
}

function TermsDialog() {
  const terms = useComponents((state) => state.terms);
  // What was open, while the dialog animates out.
  const [shown, setShown] = useState(terms);
  if (terms && terms !== shown) setShown(terms);
  return (
    <Dialog open={!!terms} onOpenChange={(open) => !open && terms?.resolve(false)}>
      <DialogContent className="flex max-h-[90vh] flex-col sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Terms of the Microsoft components</DialogTitle>
          <DialogDescription>
            This tool uses components that Microsoft licenses. Accept their terms once to use them.
          </DialogDescription>
        </DialogHeader>
        <div tabIndex={0} role="region" aria-label="Terms" className="min-h-0 flex-1 overflow-auto rounded-md border p-3 select-text">
          {shown?.texts.map(({ title, text }) => (
            <section key={title} className="pb-6 last:pb-0">
              <h2 className="pb-2 text-sm font-semibold">{title}</h2>
              <pre className="font-mono text-xs whitespace-pre-wrap text-muted-foreground">{text}</pre>
            </section>
          ))}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => terms?.resolve(false)}>
            Decline
          </Button>
          <Button onClick={() => terms?.resolve(true)}>Accept terms</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function LanguageDialog() {
  const open = useComponents((state) => state.languageOpen);
  const setOpen = useComponents((state) => state.setLanguageOpen);
  const [progress, setProgress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const installing = useRef(false);

  async function install() {
    if (installing.current) return;
    installing.current = true;
    setError(null);
    setProgress("Starting the download…");
    try {
      await management.installLanguage((event) => setProgress(event.message));
      resetLanguageComponent();
      useComponents.setState((state) => ({ installed: state.installed + 1 }));
      toast.success("SQL Tools Service installed");
      setOpen(false);
    } catch (error) {
      setError(errorMessage(error));
      // Seen also where the dialog was hidden meanwhile.
      if (!useComponents.getState().languageOpen) {
        toast.error("Could not install SQL Tools Service", { description: errorMessage(error) });
      }
    } finally {
      installing.current = false;
      setProgress(null);
    }
  }

  return (
    // The download goes on if the dialog is closed, and reports in a toast.
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Download SQL Tools Service?</DialogTitle>
          <DialogDescription>
            It adds IntelliSense and error checking to the editor. Without it, suggestions come from the
            database catalog.
          </DialogDescription>
        </DialogHeader>
        <p className="text-sm wrap-anywhere">
          Version {SQL_TOOLS_VERSION}, about 90 MB, from Microsoft's release on github.com/microsoft/sqltoolsservice.
          Quervio checks its SHA-256 before installing it.
        </p>
        <p className="text-sm text-muted-foreground">
          It is Microsoft software, under the terms in its package, and not part of Quervio.
        </p>
        {progress && <Notice busy>{progress}</Notice>}
        {error && <Notice error>{error}</Notice>}
        <DialogFooter>
          <Button
            variant="ghost"
            disabled={progress !== null}
            onClick={() => {
              declineLanguageOffer();
              setOpen(false);
            }}
          >
            Don't ask again
          </Button>
          <Button variant="outline" onClick={() => setOpen(false)}>
            {progress === null ? "Not now" : "Hide"}
          </Button>
          <Button disabled={progress !== null} onClick={() => void install()}>
            {progress === null ? "Download and install" : "Installing…"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
