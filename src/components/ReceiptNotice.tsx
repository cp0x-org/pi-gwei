import { Alert, Box, Button, Link, Typography } from '@mui/material';
import { useIntl } from 'react-intl';
import type { Tracked } from 'utils/receipts';

interface Props {
  id: string;
  transaction: Tracked;
  explorer?: string;
  onCheck: () => void;
}

export default function ReceiptNotice({ id, transaction: tx, explorer, onCheck }: Props) {
  const intl = useIntl();
  const text = (state: string) => intl.formatMessage({ id: 'receipt.' + state });
  const link = (hash: string, label: string) => {
    const caption = text(label) + ' ' + hash.slice(0, 8) + '…' + hash.slice(-6);
    return explorer ? (
      <Link href={explorer + '/tx/' + hash} target="_blank" rel="noopener noreferrer" title={hash}>
        {caption}
      </Link>
    ) : (
      <code>
        {text(label)} {hash}
      </code>
    );
  };
  return (
    <Alert
      id={id}
      role={tx.status === 'reverted' ? 'alert' : 'status'}
      severity={tx.status === 'confirmed' ? 'success' : tx.status === 'reverted' ? 'error' : 'info'}
      sx={{ width: '100%', minWidth: 0, overflowWrap: 'anywhere', '& .MuiAlert-message': { minWidth: 0 } }}
    >
      <Typography variant="body2">{tx.summary}</Typography>
      {text(tx.status)}
      <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }}>
        {link(tx.hash, 'view')}
        {tx.originalHash !== tx.hash && link(tx.originalHash, 'original')}
        {tx.status === 'unknown' && (
          <Button size="small" type="button" onClick={onCheck}>
            {text('check')}
          </Button>
        )}
      </Box>
      {tx.volatile && <Typography variant="caption">{text('volatile')}</Typography>}
    </Alert>
  );
}
