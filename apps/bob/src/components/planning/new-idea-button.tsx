"use client";

import { useRouter } from "next/navigation";
import { PlusIcon } from "@radix-ui/react-icons";
import { Button } from "@gmacko/core/ui/button";

interface NewIdeaButtonProps {
  workspaceId: string;
  projectId: string;
  className?: string;
}

export function NewIdeaButton({ workspaceId, projectId, className }: NewIdeaButtonProps) {
  const router = useRouter();
  const query = new URLSearchParams({
    workspace: workspaceId,
    project: projectId,
    view: "documents",
    new: "idea",
  });
  return (
    <Button
      variant="outline"
      onClick={() => router.push("/planning?" + query)}
      className={className}
    >
      <PlusIcon className="mr-1.5 h-4 w-4" />
      New Idea
    </Button>
  );
}
