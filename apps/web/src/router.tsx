import { useEffect, useState } from 'react';

/** Roteador mínimo baseado em hash (#/rota/:param). */
export function useRoute() {
  const [hash, setHash] = useState(location.hash || '#/');
  useEffect(() => {
    const on = () => setHash(location.hash || '#/');
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return hash.slice(1).split('?')[0]!.split('/').filter(Boolean);
}

export const go = (path: string) => {
  location.hash = `#${path}`;
};

export function Link(props: { to: string; children: React.ReactNode; className?: string }) {
  return (
    <a href={`#${props.to}`} className={props.className}>
      {props.children}
    </a>
  );
}
