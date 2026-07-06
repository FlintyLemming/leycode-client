import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useApp } from "@/store/app-store";

export default function HomePage() {
  const { snapshot } = useApp();
  return (
    <Card>
      <CardHeader><CardTitle>状态</CardTitle></CardHeader>
      <CardContent className="text-sm text-muted-foreground">
        已登录：{snapshot?.account?.displayName ?? "-"} @ {snapshot?.group?.name ?? "-"}（首页正式版见 Task S9）
      </CardContent>
    </Card>
  );
}
