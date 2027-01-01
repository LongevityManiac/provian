import { cliCommand } from '../cli-command';

/** One instruction for the installer, the observer and the diagnostic commands. */
export const DIRECT_LAUNCHER_GUIDANCE =
  'Your harness hands commands directly to child processes. The process lane cannot distinguish your commands and mints nothing. '
  + 'Use session files if your program saves them, otherwise the local model proxy, otherwise OpenTelemetry (OTel). '
  + 'Run ' + cliCommand('witness instructions') + ' and configure one supported lane for this program. '
  + 'Setup is incomplete until that lane witnesses a new real tool call. For a configured program check ' + cliCommand('witness status')
  + ' for setup_complete:true. For automatic session capture check ' + cliCommand('witness health')
  + ' for a new observation. If none is available, this setup cannot witness your commands. Never submit work yourself.';
