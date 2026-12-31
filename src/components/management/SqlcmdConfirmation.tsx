import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useSqlcmdConfirmation } from "@/stores/sqlcmd";
import { cn } from "@/lib/utils";
import { codeClass } from "./shared";
export function SqlcmdConfirmation() {
  const { pending, answer } = useSqlcmdConfirmation();
  const fileAccess = pending?.purpose === "fileAccess";
  return (
    <Dialog open={!!pending} onOpenChange={(open) => !open && answer(false)}>
      <DialogContent {...(!fileAccess && !pending?.localCommands && { "aria-describedby": undefined })} className="flex max-h-[90vh] max-w-4xl flex-col">
        <DialogHeader>
          <DialogTitle>{fileAccess ? "Allow SQLCMD include file access?" : "Review expanded SQLCMD script"}</DialogTitle>
          {/* Only what the two consents risk; an ordinary expanded script speaks for itself. */}
          {(fileAccess || pending?.localCommands) && (
            <DialogDescription>
              {fileAccess
                ? "Network paths may contact remote servers with your operating system account. Nothing runs yet."
                : "This script runs local commands or writes files."}
            </DialogDescription>
          )}
        </DialogHeader>
        <pre className={cn(codeClass, "min-h-0 flex-1")}>
          {pending?.script}
        </pre>
        <DialogFooter>
          <Button variant="outline" onClick={() => answer(false)}>
            Cancel
          </Button>
          <Button onClick={() => answer(true)}>
            {fileAccess ? "Allow reading include files" : "Confirm and execute SQLCMD"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
