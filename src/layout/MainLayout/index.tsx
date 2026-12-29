import { useLayoutEffect, useRef, type MouseEvent } from 'react';
import { Outlet, useHref, useLocation, useNavigate } from 'react-router-dom';
import { useIntl } from 'react-intl';
import { AppShell } from '@cp0x/pi-ui';
// The top menu of cp0x.com, the same in every cp0x interface: registers <cp0x-site-menu>.
import '@cp0x/site-menu';
import type {} from '@cp0x/site-menu/react';
import Container from '@mui/material/Container';

import ConnectButtonCustom from 'components/ConnectButtonCustom';
import LanguageSwitcher from 'components/LanguageSwitcher';
import { donate, footerLinks, socials } from './Footer';
import './MainLayout.css';

export default function MainLayout() {
  const intl = useIntl();
  const shellRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const homeHref = useHref('/');
  const location = useLocation();

  const localizedFooterLinks = footerLinks.map(({ href, label, labelId }) => ({
    href,
    label: labelId === undefined ? label : intl.formatMessage({ id: labelId, defaultMessage: label }),
    newTab: /^https?:/.test(href)
  }));
  const socialLinks = socials.map(({ labelId, label, ...social }) => ({
    ...social,
    label: intl.formatMessage({ id: labelId, defaultMessage: label })
  }));

  const handleShellClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!(event.target instanceof Element)) return;
    const link = event.target.closest<HTMLAnchorElement>('a[href]');
    const header = link?.closest('header');
    if (!link || header?.parentElement?.parentElement !== event.currentTarget) return;

    if (
      link.getAttribute('href') !== homeHref ||
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }

    event.preventDefault();
    // Home is the one page: on it, replace the entry as a router link does, so Back leaves the site in one step.
    navigate('/', { replace: location.pathname === '/' && location.search === '' && location.hash === '' });
  };

  useLayoutEffect(() => {
    const header = shellRef.current?.querySelector<HTMLElement>(':scope > div > header');
    if (!header) return;

    const rootStyle = document.documentElement.style;
    const updateHeaderHeight = () => rootStyle.setProperty('--app-header-h', `${header.offsetHeight}px`);
    updateHeaderHeight();

    const resizeObserver = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(updateHeaderHeight);
    resizeObserver?.observe(header, { box: 'border-box' });

    return () => {
      resizeObserver?.disconnect();
      rootStyle.removeProperty('--app-header-h');
    };
  }, []);

  return (
    <div ref={shellRef} className="gwei-shell" onClick={handleShellClick}>
      <AppShell
        product="Gwei Names"
        homeHref={homeHref}
        // The short header: cp0x, Permissionless Interfaces and More leave room for the interface's own controls.
        menu={<cp0x-site-menu locale={intl.locale} compact />}
        labels={{
          menu: intl.formatMessage({ id: 'site.openMenu', defaultMessage: 'Open site menu' }),
          closeMenu: intl.formatMessage({ id: 'site.closeMenu', defaultMessage: 'Close site menu' }),
          nav: intl.formatMessage({ id: 'site.linksLabel', defaultMessage: 'cp0x site links' }),
          copied: intl.formatMessage({ id: 'common.copied', defaultMessage: 'Copied' }),
          copyFailed: intl.formatMessage({ id: 'common.addressCopyFailed', defaultMessage: 'Failed to copy address' }),
          copyAddress: (label) => intl.formatMessage({ id: 'common.copyLabelAddress', defaultMessage: 'Copy {label} address' }, { label })
        }}
        actions={
          <>
            <LanguageSwitcher />
            <ConnectButtonCustom chainStatus="icon" />
          </>
        }
        donate={donate}
        socials={socialLinks}
        footerLinks={localizedFooterLinks}
      >
        <Container data-ui="page" id="main-content" maxWidth="lg" sx={{ pt: 2, pb: 4 }}>
          <Outlet />
        </Container>
      </AppShell>
    </div>
  );
}
