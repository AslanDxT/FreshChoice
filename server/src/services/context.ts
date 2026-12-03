import type { AppConfig } from '../config.js';
import type { Mailer } from '../lib/mailer.js';

export interface Services {
  config: AppConfig;
  mailer: Mailer;
}
