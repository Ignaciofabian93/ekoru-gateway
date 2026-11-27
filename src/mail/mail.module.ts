import { Module } from '@nestjs/common';
import { NotificationsClient } from './notifications.client';

/**
 * The gateway's mail concerns: telling the users subgraph that a sign-in
 * happened, and asking it to email a sign-in code (WEB-20). Templates,
 * preferences and SMTP all live in ekoru-users.
 */
@Module({
  providers: [NotificationsClient],
  exports: [NotificationsClient],
})
export class MailModule {}
