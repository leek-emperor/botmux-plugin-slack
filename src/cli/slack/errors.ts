import { hostOnlyCommandMessage } from '../../shared/sandbox-host-hint.js';

export function slackCliFailure(error: unknown): { exitCode: number; message: string; usage?: boolean } {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const reason = error instanceof Error ? error.message : '';
  if (reason === 'usage' || code?.startsWith('ERR_PARSE_ARGS_')) {
    return { exitCode: 2, message: 'Slack 命令参数不正确。', usage: true };
  }
  if (reason === 'cancelled' || reason === 'slack_identify_cancelled') {
    return { exitCode: 0, message: '已取消，未提交配置或身份结果。' };
  }
  if (code === 'FILE_LOCK_TIMEOUT') {
    return { exitCode: 1, message: '实例或配置正被占用；请先停止该连接的网关成员，再重试。不会强杀已有实例。' };
  }
  const messages: Record<string, string> = {
    slack_host_required: hostOnlyCommandMessage('slack'),
    slack_identify_output_exists: '身份输出文件已存在，拒绝覆盖；请用 --output 指定一个尚不存在的新文件。',
    slack_identify_output_failed: '无法安全保存身份结果；请检查输出目录权限和磁盘状态，未确认验证成功。',
    slack_identify_timeout: '身份验证超时；请检查 Slack Socket Mode、Event Subscriptions 与机器人安装状态，然后重试。',
    slack_identify_connection_failed: 'Slack 认证或 Socket Mode 连接失败；请核对 App-Level Token（xapp-）与 Bot Token（xoxb-）。',
    already_configured: '该 Slack 工作区机器人已配置，首次接入不会覆盖；请使用现有配置启动或用 identify 验证其它账号。',
    slack_setup_port_conflict: '专用 Core 端口与已登记连接冲突；请重新运行 setup 选择其它端口。',
    slack_setup_registry_unavailable: '无法核验已登记连接的端口；请先修复私有配置，再运行 setup。',
    slack_log_target_invalid: '日志目标必须是当前数据根 connections/<哈希>/config.json 的登记路径。',
    slack_status_unavailable: '无法读取 Slack 登记或状态文件，运行状态未知；请在宿主终端运行 botmux slack status 核查，不要据此重启。',
  };
  return {
    exitCode: 1,
    message: messages[reason] ?? 'Slack 操作未完成：请检查私有配置、权限、磁盘或连接状态；敏感错误详情不会打印。',
  };
}
