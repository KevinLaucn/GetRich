import { createRoot } from 'react-dom/client';
import { Providers } from './app/Providers';
import { AppEntry } from './app/AppEntry';
import './styles/index.css';

createRoot(document.getElementById('root')).render(
  <Providers>
    <AppEntry />
  </Providers>,
);
