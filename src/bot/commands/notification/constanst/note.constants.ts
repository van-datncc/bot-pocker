export const NOTE_REPEAT = [
  { label: 'Chỉ 1 ngày', value: 'once' },
  { label: 'Hằng ngày',  value: 'daily' },
  { label: 'Hằng tuần',  value: 'weekly' },
  { label: 'Hằng tháng', value: 'monthly' },
] as const;

export const REPEAT_VALUES = new Set(['once','daily','weekly','monthly']);

export const DOW_OPTIONS = [
  { label: 'Chủ nhật', value: 0 }, { label: 'Thứ 2', value: 1 },
  { label: 'Thứ 3', value: 2 },    { label: 'Thứ 4', value: 3 },
  { label: 'Thứ 5', value: 4 },    { label: 'Thứ 6', value: 5 },
  { label: 'Thứ 7', value: 6 },
] as const;
export const DOM_OPTIONS = Array.from({ length: 31 }, (_, i) => ({ label: `Ngày ${i + 1}`, value: i + 1 }));