import { useEffect, useRef, useState } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import List from '@mui/material/List';
import ListItemButton from '@mui/material/ListItemButton';
import ListItemText from '@mui/material/ListItemText';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import SearchIcon from '@mui/icons-material/SearchOutlined';
import MyLocationIcon from '@mui/icons-material/MyLocationOutlined';
import 'leaflet/dist/leaflet.css';

/**
 * Picks a unit's Face Attendance location on an OpenStreetMap map.
 *
 * Click the map to place the point, or search an address. The circle shows the
 * attendance radius. Leaflet is loaded only when the picker opens, so no other
 * screen pays for it.
 *
 * Address search uses OpenStreetMap's Nominatim service, which asks for one
 * search per explicit request -- so it runs on Enter or the button, never as
 * you type. Tiles and search come from openstreetmap.org; no key is needed.
 */

const DEFAULT_CENTRE = [-6.8, 39.28]; // Dar es Salaam
const TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors';

const toNumber = (value) => (value === '' || value === null || value === undefined ? null : Number(value));
const round = (value) => Math.round(value * 1e6) / 1e6;

const UnitLocationPicker = ({ latitude, longitude, radius, onChange, disabled = false }) => {
  const container = useRef(null);
  const map = useRef(null);
  const layers = useRef({});
  const leaflet = useRef(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState(null);
  const [locating, setLocating] = useState(false);

  const lat = toNumber(latitude);
  const lng = toNumber(longitude);
  const hasPoint = Number.isFinite(lat) && Number.isFinite(lng);
  const metres = toNumber(radius) || 100;

  /* --- create the map once --------------------------------------------- */
  useEffect(() => {
    let cancelled = false;
    let resizeTimer = null;

    import('leaflet')
      .then((module) => {
        if (cancelled || !container.current) return;
        const L = module.default ?? module;
        leaflet.current = L;

        const instance = L.map(container.current, { zoomControl: true, attributionControl: true });
        L.tileLayer(TILE_URL, { maxZoom: 19, attribution: ATTRIBUTION }).addTo(instance);
        instance.setView(hasPoint ? [lat, lng] : DEFAULT_CENTRE, hasPoint ? 17 : 11);

        instance.on('click', (event) => {
          if (disabled) return;
          onChangeRef.current({ latitude: round(event.latlng.lat), longitude: round(event.latlng.lng) });
        });

        map.current = instance;
        setReady(true);
        // The dialog animates open; measure again once it has settled.
        resizeTimer = setTimeout(() => instance.invalidateSize(), 350);
      })
      .catch(() => setLoadError('The map could not be loaded. You can still type the latitude and longitude.'));

    return () => {
      cancelled = true;
      clearTimeout(resizeTimer);
      map.current?.remove();
      map.current = null;
      layers.current = {};
    };
    // Created once; the point and radius are synchronised below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* --- keep the marker and circle in step with the form ----------------- */
  useEffect(() => {
    const L = leaflet.current;
    const instance = map.current;
    if (!ready || !L || !instance) return;

    layers.current.marker?.remove();
    layers.current.circle?.remove();
    layers.current = {};
    if (!hasPoint) return;

    layers.current.circle = L.circle([lat, lng], { radius: metres, color: '#1565c0', weight: 2, fillOpacity: 0.12 }).addTo(instance);
    layers.current.marker = L.circleMarker([lat, lng], { radius: 7, color: '#ffffff', weight: 2, fillColor: '#1565c0', fillOpacity: 1 }).addTo(instance);
    if (!instance.getBounds().contains([lat, lng])) instance.setView([lat, lng], Math.max(instance.getZoom(), 16));
  }, [ready, hasPoint, lat, lng, metres]);

  const search = async () => {
    const term = query.trim();
    if (term.length < 3) return;
    setSearching(true);
    setSearchError(null);
    try {
      const response = await fetch(
        `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&q=${encodeURIComponent(term)}`,
        { headers: { Accept: 'application/json' } },
      );
      if (!response.ok) throw new Error(String(response.status));
      const found = await response.json();
      setResults(found);
      if (!found.length) setSearchError('No place found. Try a different search, or click the map.');
    } catch {
      setSearchError('Search is unavailable right now. Click the map to place the point instead.');
    } finally {
      setSearching(false);
    }
  };

  const choose = (place) => {
    const latitudeValue = round(Number(place.lat));
    const longitudeValue = round(Number(place.lon));
    onChange({ latitude: latitudeValue, longitude: longitudeValue, locationName: String(place.display_name ?? '').slice(0, 200) });
    setResults([]);
    map.current?.setView([latitudeValue, longitudeValue], 17);
  };

  const useMyLocation = () => {
    if (!navigator.geolocation) return;
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => {
        setLocating(false);
        onChange({ latitude: round(coords.latitude), longitude: round(coords.longitude) });
        map.current?.setView([coords.latitude, coords.longitude], 17);
      },
      () => {
        setLocating(false);
        setSearchError('Your location could not be read. Allow location access or click the map.');
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 },
    );
  };

  return (
    <Stack spacing={1}>
      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
        <TextField
          size="small"
          fullWidth
          label="Search a place or address"
          value={query}
          disabled={disabled}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              search();
            }
          }}
        />
        <Stack direction="row" spacing={1}>
          <Button
            variant="outlined"
            size="small"
            onClick={search}
            disabled={disabled || searching || query.trim().length < 3}
            startIcon={searching ? <CircularProgress size={14} /> : <SearchIcon />}
            sx={{ whiteSpace: 'nowrap' }}
          >
            Search
          </Button>
          <Button
            variant="outlined"
            size="small"
            onClick={useMyLocation}
            disabled={disabled || locating}
            startIcon={locating ? <CircularProgress size={14} /> : <MyLocationIcon />}
            sx={{ whiteSpace: 'nowrap' }}
          >
            My location
          </Button>
        </Stack>
      </Stack>

      {results.length > 0 && (
        <Paper variant="outlined">
          <List dense disablePadding>
            {results.map((place) => (
              <ListItemButton key={place.place_id} onClick={() => choose(place)}>
                <ListItemText primary={place.display_name} slotProps={{ primary: { variant: 'body2' } }} />
              </ListItemButton>
            ))}
          </List>
        </Paper>
      )}
      {searchError && <Alert severity="info">{searchError}</Alert>}
      {loadError && <Alert severity="warning">{loadError}</Alert>}

      <Box
        ref={container}
        sx={{ height: 300, width: '100%', borderRadius: 1, border: 1, borderColor: 'divider', overflow: 'hidden', zIndex: 0 }}
        aria-label="Map: click to set the unit location"
      />
      <Typography variant="caption" color="text.secondary">
        {hasPoint
          ? `Selected ${lat.toFixed(6)}, ${lng.toFixed(6)} · the circle is the ${metres} m attendance radius. Click elsewhere to move it.`
          : 'Click the map to set the unit location.'}
      </Typography>
    </Stack>
  );
};

export default UnitLocationPicker;
