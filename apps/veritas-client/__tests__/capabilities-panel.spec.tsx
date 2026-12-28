import { render, screen, waitFor } from '@testing-library/react';
import { CapabilitiesPanel } from '../components/nerv/capabilities-panel';
import { fetchCapabilities, type SystemCapabilities } from '../lib/api';

jest.mock('../lib/api', () => {
  const actual = jest.requireActual('../lib/api');
  return {
    ...actual,
    fetchCapabilities: jest.fn(),
  };
});

const mockedFetchCapabilities = fetchCapabilities as jest.MockedFunction<typeof fetchCapabilities>;

describe('CapabilitiesPanel live signal count', () => {
  afterEach(() => {
    jest.resetAllMocks();
  });

  it('excludes explicitly unavailable plugin signal sources from the live count', async () => {
    const payload: SystemCapabilities = {
      connectors: [{ platform: 'rss', status: 'live' }],
      feeds: {
        total: 10,
        tier1: 5,
        stateMedia: 1,
        publicBroadcaster: 2,
        domesticAudience: 3,
        languages: ['en'],
      },
      signals: [
        { name: 'USGS Earthquakes', kind: 'geophysical', intervalMinutes: 5 },
        { name: 'GDACS Disasters', kind: 'disaster', intervalMinutes: 15 },
        {
          name: 'Plugin Live Feed',
          kind: 'network',
          intervalMinutes: 10,
          pluginId: 'veritas.plugin.live',
          available: true,
        },
        {
          name: 'Plugin Offline Feed',
          kind: 'orbital',
          intervalMinutes: 30,
          pluginId: 'veritas.plugin.offline',
          available: false,
        },
      ],
      analysis: {
        llm: { available: false, chatModel: null, reasoningModel: null },
        features: {},
      },
      searchModes: ['topic', 'claim', 'person'],
      timeRangeFormats: ['<n>h', '<n>d', '<n>m', 'YYYY-MM-DD_YYYY-MM-DD'],
    };

    mockedFetchCapabilities.mockResolvedValue(payload);

    render(<CapabilitiesPanel />);

    await waitFor(() => {
      expect(screen.getByText(/3 live signal sources/i)).toBeTruthy();
    });
    expect(screen.getByText(/1 offline/i)).toBeTruthy();
    expect(screen.queryByText(/4 live signal sources/i)).toBeNull();
  });
});
