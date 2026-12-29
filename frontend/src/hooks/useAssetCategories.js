import { useCallback, useEffect, useState } from 'react';

import payrollService from '@services/modules/payroll.service.js';
import { BUILT_IN_ASSET_CATEGORIES, categoryLabel } from '@utils/assetCategories.js';

/**
 * The asset categories from the server: the built-in ones plus those added
 * from the Add asset form. Starts with the built-in list so a dropdown is
 * never empty while it loads, and keeps it if the request fails.
 */
const useAssetCategories = ({ enabled = true } = {}) => {
  const [categories, setCategories] = useState(BUILT_IN_ASSET_CATEGORIES);

  const reload = useCallback(async () => {
    try {
      const response = await payrollService.listAssetCategories();
      const list = Array.isArray(response.data) && response.data.length ? response.data : BUILT_IN_ASSET_CATEGORIES;
      setCategories(list);
      return list;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    if (enabled) reload();
  }, [enabled, reload]);

  const labelOf = useCallback((code) => categoryLabel(categories, code), [categories]);

  return { categories, reload, labelOf };
};

export default useAssetCategories;
