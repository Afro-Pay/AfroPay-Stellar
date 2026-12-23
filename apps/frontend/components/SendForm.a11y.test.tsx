import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import axe from 'axe-core';
import { createElement } from 'react';
import SendForm from './SendForm';
import { useWalletStore } from '../store/walletStore';
import { getFxRate, type SimulationResult } from '../lib/api';

vi.mock('../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/api')>();
  return {
    ...actual,
    getFxRate: vi.fn(async (from: string, to: string) => ({
      rate: 1550,
      from,
      to,
    })),
  };
});

afterEach(() => cleanup());

async function expectNoSeriousAxeViolations(container: HTMLElement) {
  const { violations } = await axe.run(container, {
    rules: {
      // jsdom has no layout/canvas implementation for color computation.
      'color-contrast': { enabled: false },
    },
  });
  const seriousViolations = violations.filter(({ impact }) =>
    impact === 'critical' || impact === 'serious',
  ); 

  expect(seriousViolations).toEqual([]);
}

const OK_SIMULATION: SimulationResult = {
  status: 'ok',
  path: ['XLM'],
  sourceAmount: '10',
  estimatedDestinationAmount: '10',
  minimumDestinationAmount: '9.95',
  effectiveRate: 1,
  rateExpiresAt: null,
  issues: [],
};

const DESTINATION_A = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWXYZ';
const DESTINATION_B = 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBQRST';

function renderSendForm() {
  const queryClient = new QueryClient();
  return render(
    createElement(QueryClientProvider, { client: queryClient }, createElement(SendForm)),
  );
}

async function fillAndPreview(destination: string, amount = '10') {
  fireEvent.change(screen.getByLabelText('Destination public key'), {
    target: { value: destination },
  });
  fireEvent.change(screen.getByLabelText('Amount'), { target: { value: amount } });
  fireEvent.click(screen.getByRole('button', { name: 'Preview Transfer' }));
  return screen.findByRole('button', { name: 'Confirm Send' });
}

describe('SendForm destination confirmation', () => {
  let simulateTransfer: (data: {
    destinationPublicKey: string;
    amount: string;
    assetCode: string;
    assetIssuer?: string;
  }) => Promise<SimulationResult>;
  let sendTransfer: (data: {
    destinationPublicKey: string;
    amount: string;
    assetCode: string;
    assetIssuer?: string;
    memo?: string;
  }) => Promise<{ txId?: string }>;

  beforeEach(() => {
    simulateTransfer = vi.fn(async () => OK_SIMULATION);
    sendTransfer = vi.fn(async () => ({ txId: 'tx-1' }));
    useWalletStore.setState({
      simulateTransfer,
      sendTransfer,
      sendError: null,
      isLoadingSend: false,
      clearError: () => {},
    });
  });

  test('disables Confirm Send until the last 4 destination characters are retyped', async () => {
    renderSendForm();
    const confirmButton = (await fillAndPreview(DESTINATION_A)) as HTMLButtonElement;

    expect(confirmButton.disabled).toBe(true);
    expect(screen.getByText(/enable sending/i)).toBeTruthy();

    const confirmInput = screen.getByLabelText(/Confirm destination/i) as HTMLInputElement;

    fireEvent.change(confirmInput, { target: { value: 'ABCD' } });
    expect(confirmButton.disabled).toBe(true);

    fireEvent.change(confirmInput, { target: { value: 'wxyz' } });
    expect(confirmButton.disabled).toBe(false);

    fireEvent.click(confirmButton);
    await waitFor(() => expect(sendTransfer).toHaveBeenCalledTimes(1));
  });

  test('re-arms the confirmation gate when the destination address changes', async () => {
    renderSendForm();
    const confirmButton = (await fillAndPreview(DESTINATION_A)) as HTMLButtonElement;
    fireEvent.change(screen.getByLabelText(/Confirm destination/i), {
      target: { value: 'WXYZ' },
    });
    expect(confirmButton.disabled).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Modify' }));
    const secondConfirmButton = (await fillAndPreview(DESTINATION_B)) as HTMLButtonElement;
    const secondConfirmInput = screen.getByLabelText(/Confirm destination/i) as HTMLInputElement;

    expect(secondConfirmButton.disabled).toBe(true);
    expect(secondConfirmInput.value).toBe('');

    fireEvent.change(secondConfirmInput, { target: { value: 'wxyz' } });
    // The stale (previous) suffix must no longer satisfy the new address.
    expect(secondConfirmButton.disabled).toBe(true);

    fireEvent.change(secondConfirmInput, { target: { value: 'QRST' } });
    expect(secondConfirmButton.disabled).toBe(false);
  });

  test('review step has no serious axe violations', async () => {
    const { container } = renderSendForm();
    await fillAndPreview(DESTINATION_A);
    await expectNoSeriousAxeViolations(container);
  });
});

describe('SendForm real-time FX rate preview', () => {
  beforeEach(() => {
    vi.mocked(getFxRate).mockReset();
    vi.mocked(getFxRate).mockImplementation(async (from: string, to: string) => ({
      rate: 1550,
      from,
      to,
    }));
    useWalletStore.setState({
      simulateTransfer: vi.fn(async () => OK_SIMULATION),
      sendTransfer: vi.fn(async () => ({ txId: 'tx-1' })),
      sendError: null,
      isLoadingSend: false,
      clearError: () => {},
    });
  });

  test('debounces FX rate fetch by 300ms, shows spinner while loading, and renders formatted conversion', async () => {
    let resolveRate!: (value: { rate: number; from: string; to: string }) => void;
    vi.mocked(getFxRate).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRate = resolve;
        }),
    );

    renderSendForm();
    const amountInput = screen.getByLabelText('Amount');
    fireEvent.change(amountInput, { target: { value: '100' } });

    // Should not fire immediately before 300ms debounce elapses.
    expect(getFxRate).not.toHaveBeenCalled();

    // Wait for debounce to trigger the fetch and show the spinner.
    await waitFor(() => expect(getFxRate).toHaveBeenCalledWith('XLM', 'NGN'));
    expect(screen.getByTestId('fx-rate-spinner')).toBeTruthy();

    resolveRate({ rate: 1550, from: 'XLM', to: 'NGN' });

    await waitFor(() => {
      expect(screen.getByTestId('fx-rate-preview').textContent).toContain('≈ ₦155,000 NGN');
    });
    expect(screen.queryByTestId('fx-rate-spinner')).toBeNull();
  });

  test('updates FX rate automatically when asset selector changes', async () => {
    vi.mocked(getFxRate).mockImplementation(async (from: string, to: string) => ({
      rate: from === 'USDC' ? 1600 : 1550,
      from,
      to,
    }));

    renderSendForm();
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '10' } });

    await waitFor(() => {
      expect(screen.getByTestId('fx-rate-preview').textContent).toContain('≈ ₦15,500 NGN');
    });

    // Open AssetPicker combobox and select USDC.
    fireEvent.click(screen.getByRole('combobox', { name: 'Asset' }));
    fireEvent.click(screen.getByRole('option', { name: /USDC/i }));

    await waitFor(() => expect(getFxRate).toHaveBeenCalledWith('USDC', 'NGN'));
    await waitFor(() => {
      expect(screen.getByTestId('fx-rate-preview').textContent).toContain('≈ ₦16,000 NGN');
    });
  });

  test('shows unavailable message on null rate or error without blocking form submission', async () => {
    vi.mocked(getFxRate).mockResolvedValueOnce({ rate: null, from: 'XLM', to: 'NGN' });

    renderSendForm();
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '25' } });

    await waitFor(() => {
      expect(screen.getByTestId('fx-rate-preview').textContent).toContain(
        'Rate unavailable for this pair',
      );
    });

    // Form submission must remain completely unaffected.
    fireEvent.change(screen.getByLabelText('Destination public key'), {
      target: { value: DESTINATION_A },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Preview Transfer' }));
    expect(await screen.findByRole('button', { name: 'Confirm Send' })).toBeTruthy();
  });

  test('FX preview has no serious axe violations', async () => {
    const { container } = renderSendForm();
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '100' } });

    await waitFor(() => {
      expect(screen.getByTestId('fx-rate-preview').textContent).toContain('≈ ₦155,000 NGN');
    });
    await expectNoSeriousAxeViolations(container);
  });
});

