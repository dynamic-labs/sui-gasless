import { useDynamicContext, useIsLoggedIn } from "@dynamic-labs/sdk-react-core";
import { isSuiWallet } from "@dynamic-labs/sui";
import { useState, useEffect, useCallback } from "react";
import { Transaction } from "@mysten/sui/transactions";
import "./Send.css";

const MIST_PER_SUI = 1_000_000_000;
const USDC_COIN_TYPE =
  "0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC";
const USDC_DECIMALS = 6;
const USDC_PER_UNIT = Math.pow(10, USDC_DECIMALS);

export default function Send() {
  const isLoggedIn = useIsLoggedIn();
  const { primaryWallet } = useDynamicContext();
  const [isLoading, setIsLoading] = useState(false);
  const [result, setResult] = useState("");
  const [recipientAddress, setRecipientAddress] = useState("");
  const [amount, setAmount] = useState("");
  const [balances, setBalances] = useState({ sui: "0", usdc: "0" });
  const [isBalanceLoading, setIsBalanceLoading] = useState(false);
  const [txSignature, setTxSignature] = useState<string | null>(null);
  const [currentStage, setCurrentStage] = useState<string>("initial");

  const fetchBalances = useCallback(async () => {
    if (!primaryWallet || !isSuiWallet(primaryWallet)) {
      setBalances({ sui: "0", usdc: "0" });
      return;
    }

    setIsBalanceLoading(true);
    try {
      const walletClient = await primaryWallet.getSuiClient();
      if (!walletClient) return;

      const [suiCoins, usdcCoins] = await Promise.all([
        walletClient.getCoins({
          owner: primaryWallet.address,
          coinType: "0x2::sui::SUI",
        }),
        walletClient.getCoins({
          owner: primaryWallet.address,
          coinType: USDC_COIN_TYPE,
        }),
      ]);

      const suiBalance = (
        suiCoins.data.reduce((sum, coin) => sum + Number(coin.balance), 0) /
        MIST_PER_SUI
      ).toFixed(9);
      const usdcBalance = (
        usdcCoins.data.reduce((sum, coin) => sum + Number(coin.balance), 0) /
        USDC_PER_UNIT
      ).toFixed(USDC_DECIMALS);

      setBalances({ sui: suiBalance, usdc: usdcBalance });
    } catch (error) {
      console.error("Error fetching balances:", error);
      setBalances({ sui: "0", usdc: "0" });
    } finally {
      setIsBalanceLoading(false);
    }
  }, [primaryWallet]);

  useEffect(() => {
    if (isLoggedIn && primaryWallet && isSuiWallet(primaryWallet)) {
      fetchBalances();
    } else {
      setBalances({ sui: "0", usdc: "0" });
    }
  }, [isLoggedIn, primaryWallet, fetchBalances]);

  const sendUSDC = async () => {
    if (!primaryWallet || !isSuiWallet(primaryWallet)) {
      setResult("Wallet not connected or not a SUI wallet");
      return;
    }

    if (!recipientAddress || !amount) {
      setResult("Please enter recipient address and amount");
      return;
    }

    try {
      setIsLoading(true);
      setResult("Creating transaction...");
      setCurrentStage("creating");

      const amountInSmallestUnit = Math.floor(
        parseFloat(amount) * USDC_PER_UNIT
      );
      const walletClient = await primaryWallet.getSuiClient();

      if (!walletClient) {
        throw new Error("Failed to get SUI client from wallet");
      }

      const ownedCoins = await walletClient.getCoins({
        owner: primaryWallet.address,
        coinType: USDC_COIN_TYPE,
      });

      if (ownedCoins.data.length === 0) {
        throw new Error("No USDC coins found in wallet");
      }

      let totalAvailable = 0;
      const coinObjectsToUse = [];

      for (const coin of ownedCoins.data) {
        coinObjectsToUse.push(coin.coinObjectId);
        totalAvailable += Number(coin.balance);

        if (totalAvailable >= amountInSmallestUnit) {
          break;
        }
      }

      if (totalAvailable < amountInSmallestUnit) {
        throw new Error(
          `Insufficient USDC balance. Available: ${
            totalAvailable / USDC_PER_UNIT
          } USDC`
        );
      }

      const tx = new Transaction();
      tx.setSender(primaryWallet.address);

      let mergedCoin;
      if (coinObjectsToUse.length > 1) {
        const primaryCoin = coinObjectsToUse[0];
        const otherCoins = coinObjectsToUse.slice(1);

        tx.mergeCoins(
          tx.object(primaryCoin),
          otherCoins.map((id) => tx.object(id))
        );
        mergedCoin = tx.object(primaryCoin);
      } else {
        mergedCoin = tx.object(coinObjectsToUse[0]);
      }

      const [coinToSend] = tx.splitCoins(mergedCoin, [
        tx.pure.u64(amountInSmallestUnit),
      ]);

      tx.transferObjects([coinToSend], tx.pure.address(recipientAddress));

      setCurrentStage("building");
      const kindBytes = await tx.build({
        client: walletClient as any,
        onlyTransactionKind: true,
      });

      setResult("Requesting gas sponsorship...");
      setCurrentStage("sponsoring");

      const response = await fetch("/api/gas", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          tx: Array.from(kindBytes),
          senderAddress: primaryWallet.address,
        }),
      });

      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(errorData.error || "Failed to sponsor transaction");
      }

      const sponsorData = await response.json();

      setResult("Requesting your signature...");
      setCurrentStage("signing");

      const sponsoredBytesArray = new Uint8Array(
        Object.values(sponsorData.sponsoredBytes)
      );

      let signedTransaction;
      try {
        const sponsoredTransaction = Transaction.from(sponsoredBytesArray);
        signedTransaction = await primaryWallet.signTransaction(
          sponsoredTransaction as any
        );
      } catch (signError) {
        signedTransaction = await primaryWallet.signTransaction(
          sponsoredBytesArray as any
        );
      }

      setResult("Executing transaction...");
      setCurrentStage("executing");

      const executionResult = await walletClient.executeTransactionBlock({
        transactionBlock: sponsoredBytesArray,
        signature: [signedTransaction.signature, sponsorData.sponsorSignature],
        options: {
          showEffects: true,
          showEvents: true,
          showObjectChanges: true,
        },
      });

      setTxSignature(executionResult?.digest || null);
      setResult(`USDC transfer successful! ${executionResult.digest}`);
      setCurrentStage("complete");

      await walletClient.waitForTransaction({
        digest: executionResult.digest,
      });

      fetchBalances();
    } catch (error) {
      console.error("Error:", error);
      setTxSignature(null);
      setCurrentStage("error");
      setResult(
        `Error: ${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="send">
      <div className="usdc-transfer">
        <h2>Send USDC on Sui</h2>
        {isLoggedIn && primaryWallet && (
          <div className="balance-container">
            <div>
              <p>
                Your SUI Balance:
                <span className="balance-amount">
                  {isBalanceLoading ? "Loading..." : `${balances.sui} SUI`}
                </span>
              </p>
              <p>
                Your USDC Balance:
                <span className="balance-amount">
                  {isBalanceLoading ? "Loading..." : `${balances.usdc} USDC`}
                </span>
              </p>
            </div>
            <button
              onClick={fetchBalances}
              className="btn btn-refresh"
              title="Refresh balance"
              disabled={isBalanceLoading}
            >
              ↻
            </button>
          </div>
        )}
        <div className="input-group">
          <input
            type="text"
            placeholder="Recipient Address"
            value={recipientAddress}
            onChange={(e) => setRecipientAddress(e.target.value)}
            disabled={isLoading}
          />
          <input
            type="text"
            placeholder="Amount in USDC"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            disabled={isLoading}
          />
          <button
            className="btn btn-primary"
            onClick={sendUSDC}
            disabled={
              !isLoggedIn ||
              !primaryWallet ||
              isLoading ||
              !recipientAddress ||
              !amount
            }
          >
            {isLoading ? "Processing..." : "Send USDC"}
          </button>
        </div>
      </div>

      {(result || currentStage !== "initial") && (
        <div className="result">
          <div className="progress-container">
            <div
              className={`progress-step ${
                currentStage === "creating" ||
                currentStage === "building" ||
                currentStage === "sponsoring" ||
                currentStage === "signing" ||
                currentStage === "executing" ||
                currentStage === "complete"
                  ? "active"
                  : ""
              }`}
            >
              1. Create
            </div>
            <div
              className={`progress-step ${
                currentStage === "sponsoring" ||
                currentStage === "signing" ||
                currentStage === "executing" ||
                currentStage === "complete"
                  ? "active"
                  : ""
              }`}
            >
              2. Sponsor
            </div>
            <div
              className={`progress-step ${
                currentStage === "signing" ||
                currentStage === "executing" ||
                currentStage === "complete"
                  ? "active"
                  : ""
              }`}
            >
              3. Sign
            </div>
            <div
              className={`progress-step ${
                currentStage === "executing" || currentStage === "complete"
                  ? "active"
                  : ""
              }`}
            >
              4. Execute
            </div>
            <div
              className={`progress-step ${
                currentStage === "complete" ? "active" : ""
              }`}
            >
              5. Complete
            </div>
          </div>

          <p className="result-message">{result}</p>

          {txSignature && (
            <div className="tx-details">
              <p className="tx-signature">
                <span>Signature:</span> {txSignature}
              </p>
              <a
                href={`https://testnet.suivision.xyz/txblock/${txSignature}`}
                target="_blank"
                rel="noopener noreferrer"
                className="explorer-link"
              >
                View on Sui Vision
              </a>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
