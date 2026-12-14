import { HomePage } from './dashboard/HomePage';
import { QuotesPage } from './quotes/QuotesPage';
import { ContactsPage } from './contacts/ContactsPage';
import { MailPage } from './mail/MailPage';
import { ChatPage } from './chat/ChatPage';
import { SettingsPage } from './settings/SettingsPage';
import { normalizeDataSource } from '@/config/data-source';
const splitRoutes = new Set(['mail', 'chat', 'settings', 'contacts', 'quotes']);

export function WorkspacePage(props) {
  const { route } = props;
  const pages = {
    home: HomePage,
    quotes: QuotesPage,
    contacts: ContactsPage,
    mail: MailPage,
    chat: ChatPage,
    settings: SettingsPage,
  };
  const Page = pages[route] ?? HomePage;
  return (
    <div
      className={`business-content workspace-content-width ${splitRoutes.has(route) ? 'split-workspace-surface' : ''}`}
      key={route + ':' + normalizeDataSource(props.profile?.dataSource)}
    >
      <Page {...props} />
    </div>
  );
}
