// 2026-12-15：一键搭建网络入口：只打开引导页，对话由引导页启动时自动创建。
import { Button } from '@appica/ui-react/button'


export function AISetupLaunch() {
  return (
    <Button variant="ghost" size="sm" onClick={() => window.open('/setup-network', '_blank')}>
      一键搭建网络
    </Button>
  )
}
