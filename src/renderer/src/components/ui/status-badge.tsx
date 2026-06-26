import { Badge, type BadgeProps } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

type Tone = BadgeProps["variant"];

const STATUS_TONE: Record<string, Tone> = {
  // client / device
  active: "green",
  revoked: "red",
  online: "green",
  offline: "neutral",
  // profile
  published: "green",
  draft: "amber",
  // log result
  ok: "green",
  fail: "red",
  // action
  apply: "blue",
  poll: "neutral",
  rollback: "amber",
  error: "red",
  // auth
  "keyless-proxy": "teal",
  token: "purple",
  // announcement
  info: "blue",
  warn: "amber",
  critical: "red",
  // group role
  owner: "blue",
  admin: "purple",
  member: "neutral",
};

export function StatusBadge({
  status,
  className,
  dot = true,
}: {
  status: string;
  className?: string;
  dot?: boolean;
}) {
  const tone = STATUS_TONE[status] ?? "neutral";
  return (
    <Badge variant={tone} dot={dot} className={cn("capitalize", className)}>
      {status}
    </Badge>
  );
}
