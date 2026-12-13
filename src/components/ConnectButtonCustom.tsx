import { ConnectButton } from '@rainbow-me/rainbowkit';
import Box from '@mui/material/Box';
import { useIntl } from 'react-intl';
import { useAccount } from 'wagmi';

interface ConnectButtonCustomProps {
  showBalance?: boolean;
  chainStatus?: 'full' | 'icon' | 'name' | 'none';
  accountStatus?: 'full' | 'avatar' | 'address' | 'none';
  label?: string;
}

// Note: keep `label` as the literal 'Connect Wallet'. RainbowKit treats that exact
// value as "not overridden" and renders its own translation for the active locale
// (see RainbowKitThemeProvider); replacing it here would disable that translation.
const ConnectButtonCustom = ({ showBalance = false, chainStatus = 'icon', label = 'Connect Wallet' }: ConnectButtonCustomProps) => {
  const intl = useIntl();
  const { isConnected, chain } = useAccount();
  // Expose the network name to screen readers when the chain button shows only its icon.
  const walletStatus = !isConnected
    ? intl.formatMessage({ id: 'header.wallet.not-connected' })
    : chain
      ? intl.formatMessage({ id: 'header.wallet.connected' }, { network: chain.name })
      : intl.formatMessage({ id: 'header.wallet.unsupported-network' });

  return (
    <Box role="group" aria-label={intl.formatMessage({ id: 'header.wallet' })}>
      <span className="visually-hidden" role="status">
        {walletStatus}
      </span>
      <ConnectButton chainStatus={chainStatus} showBalance={showBalance} label={label} />
    </Box>
  );
};

export default ConnectButtonCustom;
