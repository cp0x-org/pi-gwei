import { useIntl } from 'react-intl';

// material-ui
import MenuItem from '@mui/material/MenuItem';
import Select, { SelectChangeEvent } from '@mui/material/Select';

// project imports
import useConfig from 'hooks/useConfig';

// types
import { I18n } from 'types/config';

// Language names are always written in their own language, so they are not translated.
// `short` is what the closed dropdown shows, `label` is what the options show.
const LANGUAGES: { code: I18n; short: string; label: string }[] = [
  { code: 'en', short: 'EN', label: 'English' },
  { code: 'zh', short: '中文', label: '中文' }
];

// ==============================|| LANGUAGE SWITCHER ||============================== //

export default function LanguageSwitcher() {
  const intl = useIntl();
  const { i18n, onChangeLocale } = useConfig();

  // The stored config may hold a locale this switcher does not offer; fall back to English.
  const value = LANGUAGES.some((language) => language.code === i18n) ? i18n : 'en';

  const handleChange = (event: SelectChangeEvent) => {
    onChangeLocale(event.target.value as I18n);
  };

  return (
    <Select<I18n>
      value={value}
      onChange={handleChange}
      renderValue={(code) => LANGUAGES.find((language) => language.code === code)?.short}
      variant="outlined"
      size="small"
      inputProps={{ 'aria-label': intl.formatMessage({ id: 'language.select' }) }}
      sx={{
        minWidth: 76,
        height: 40,
        bgcolor: 'var(--surface2)',
        boxShadow: 'var(--sh-button)',
        borderRadius: 'var(--r-pill)',
        color: 'var(--ink)',
        '& .MuiSelect-select': { paddingY: 0.5, paddingLeft: 1.5, fontSize: 'var(--t-body-size)', fontWeight: 500 },
        '&:hover': { bgcolor: 'var(--menu-hover)' },
        '&:hover .MuiSelect-icon': { color: 'var(--ink2)' }
      }}
    >
      {LANGUAGES.map((language) => (
        <MenuItem key={language.code} value={language.code}>
          {language.label}
        </MenuItem>
      ))}
    </Select>
  );
}
