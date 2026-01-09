import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import jwt from "jsonwebtoken";
import fetch from "node-fetch";
import { createClient } from "@supabase/supabase-js";
import axios from "axios";
import { v4 as uuidv4 } from "uuid";

dotenv.config();

const app = express();
app.use(cors());
app.use(express.json());

const STREAM_API_KEY = process.env.STREAM_API_KEY || "ape3y3rstefa";
const STREAM_API_SECRET =
  process.env.STREAM_API_SECRET ||
  "wd8rb2bf3aygdaupfvgkk7cf5a9x4vyaa26bcreczujgerpznrp2qbzyegvpgucr";

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_ANON_KEY; // service role key
const supabase = createClient(supabaseUrl, supabaseKey);

// Route to generate token
app.post("/get-stream-token", (req, res) => {
  const { userId } = req.body;
  console.log(userId);

  if (!userId) {
    return res.status(400).json({ error: "Missing userId" });
  }

  console.log("Generating token for user:", userId);

  // Generate Stream token
  const token = jwt.sign({ user_id: userId }, STREAM_API_SECRET, {
    algorithm: "HS256",
    expiresIn: "4h",
  });

  console.log(token);

  res.json({ token, apiKey: STREAM_API_KEY });
});

const PAYSTACK_SECRET_KEY =
  process.env.PAYSTACK_SECRET_KEY ||
  "sk_test_08c4c8182e0a15290dd364647cbc3357729d4165";

// Route to verify Paystack payment and update Supabase
// Route to verify Paystack payment and update Supabase
app.post("/verify-paystack", async (req, res) => {
  const { reference, userId, amount, goldAmount } = req.body;

  if (!reference || !userId || !amount) {
    return res.status(400).json({
      error: "Missing reference, userId, or amount",
    });
  }

  try {
    // 1️⃣ Verify payment with Paystack
    const verifyRes = await fetch(
      `https://api.paystack.co/transaction/verify/${reference}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
          "Content-Type": "application/json",
        },
      }
    );

    const verifyData = await verifyRes.json();
    console.log("Paystack verify:", verifyData);

    if (!verifyData.status || verifyData.data.status !== "success") {
      return res.status(400).json({ error: "Payment verification failed" });
    }

    // 2️⃣ Deduct 20% fee from payment BEFORE crediting wallet
    const fee = (20 / 100) * amount;
    const amountToSend = amount - fee;

    // 3️⃣ User is buying GOLD → Credit gold AND debit wallet
    if (goldAmount) {
      console.log("⛏ Processing GOLD purchase...");

      // 🔹 STEP A — Credit gold balance
      const { error: goldErr } = await supabase.rpc("credit_gold", {
        p_user_id: userId,
        p_amount: goldAmount,
      });

      if (goldErr) {
        console.error("❌ credit_gold error:", goldErr);
        return res.status(500).json({ error: "Gold credit failed" });
      }

      // 🔹 STEP B — Debit wallet by amountToSend
      const { error: debitErr } = await supabase.rpc("debit_wallet", {
        p_user_id: userId,
        p_amount: amountToSend,
        p_description: `Gold purchase worth ₦${amountToSend}`,
      });

      if (debitErr) {
        console.error("❌ debit_wallet error:", debitErr);
        return res.status(500).json({
          error: "Wallet debit failed after gold credit",
        });
      }

      console.log("🥇 Gold purchase completed & wallet debited");

      return res.json({
        success: true,
        type: "gold",
        credited_gold: goldAmount,
        debited_wallet: amountToSend,
        message: "Gold credited and wallet debited successfully",
      });
    }

    // 4️⃣ Otherwise → normal WALLET FUNDING
    const { error: walletErr } = await supabase.rpc("credit_wallet", {
      p_user_id: userId,
      p_amount: amountToSend,
    });

    if (walletErr) {
      console.error("❌ credit_wallet error:", walletErr);
      return res.status(500).json({ error: "Wallet funding failed" });
    }

    return res.json({
      success: true,
      type: "wallet",
      funded_amount: amountToSend,
      message: "Wallet funded successfully",
    });
  } catch (err) {
    console.error("verify-paystack error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// withdraw.js

/**
 * PAYSTACK WITHDRAWAL FLOW (Single Transfer)
 * ------------------------------------------
 * 1. Create transfer recipient
 * 2. Generate unique transfer reference
 * 3. Initiate transfer
 * 4. Listen for transfer status (via webhook)
 */

app.post("/withdraw", async (req, res) => {
  try {
    const { user_id, amount, account_number, bank_code } = req.body;
    const FEE_PERCENT = 15; // withdrawal fee %
    const fee = (FEE_PERCENT / 100) * amount;
    const amountToSend = amount - fee;
    const PAYSTACK_SECRET_KEY =
      process.env.PAYSTACK_SECRET_KEY ||
      "sk_test_08c4c8182e0a15290dd364647cbc3357729d4165";

    // 1️⃣ Get user wallet
    const { data: wallet, error: walletError } = await supabase
      .from("wallets")
      .select("*")
      .eq("user_id", user_id)
      .single();
    if (walletError) throw walletError;
    if (!wallet || wallet.balance < amount) {
      return res.status(400).json({ error: "Insufficient balance" });
    }

    // 2️⃣ If wallet already has a recipient_code, reuse it
    let recipientCode = wallet.recipient_code;

    if (!recipientCode) {
      // Verify bank account (optional)
      const verifyRes = await fetch(
        `https://api.paystack.co/bank/resolve?account_number=${account_number}&bank_code=${bank_code}`,
        {
          headers: {
            Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
          },
        }
      );

      const verifyData = await verifyRes.json();
      if (!verifyData.status) {
        return res.status(400).json({ error: "Invalid account details" });
      }

      const accountName = verifyData.data.account_name;

      // 🆕 Create transfer recipient
      const recipientRes = await axios.post(
        "https://api.paystack.co/transferrecipient",
        {
          type: "nuban",
          name: accountName,
          account_number,
          bank_code,
          currency: "NGN",
        },
        {
          headers: {
            Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
          },
        }
      );

      recipientCode = recipientRes.data.data.recipient_code;

      // 💾 Save for next time
      await supabase
        .from("wallets")
        .update({ recipient_code: recipientCode })
        .eq("user_id", user_id);
    }

    // 3️⃣ Generate unique transfer reference
    const reference = `wd_${uuidv4().replace(/-/g, "_").slice(0, 32)}`;

    // 5️⃣ Initiate Paystack transfer (user receives less)
    const transferRes = await axios.post(
      "https://api.paystack.co/transfer",
      {
        source: "balance",
        amount: Math.round(amountToSend * 100), // Paystack uses kobo
        recipient: recipientCode,
        reason: `Withdrawal of ₦${amountToSend} after ₦${fee} fee`,
        reference,
      },
      {
        headers: {
          Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
          "Content-Type": "application/json",
        },
      }
    );

    if (transferRes.data.status && transferRes.data.data.status === "pending") {
      await supabase.rpc("debit_wallet", {
        p_user_id: user_id,
        p_amount: amount,
        p_description: `Withdrawal ₦${amount} (₦${fee} fee)`,
      });
      res.json({
        success: true,
        message: "Withdrawal initiated successfully",
        data: transferRes.data.data,
        fee,
        sentToUser: amountToSend,
      });
    }
    // 6️⃣ Log transaction
    // await supabase.from("transactions").insert({
    //   user_id,
    //   type: "withdrawal",
    //   amount,
    //   reference,
    //   recipient_code: recipientCode,
    //   fee,
    //   sent_amount: amountToSend,
    //   status: transferRes.data.data.status || "pending",
    // });
  } catch (err) {
    console.error(err.response?.data || err.message);
    res.status(500).json({
      error: err.response?.data?.message || "Withdrawal failed",
    });
  }
});

// ✅ PAYSTACK WEBHOOK HANDLER
app.post(
  "/paystack/webhook",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    try {
      const crypto = await import("crypto");
      const secret = process.env.PAYSTACK_SECRET_KEY;

      // 1️⃣ Verify Paystack signature
      const hash = crypto
        .createHmac("sha512", secret)
        .update(req.body)
        .digest("hex");

      const signature = req.headers["x-paystack-signature"];
      if (hash !== signature) {
        console.log("❌ Invalid Paystack signature");
        return res.status(401).send("Invalid signature");
      }

      // 2️⃣ Parse the event
      const event = JSON.parse(req.body.toString());
      console.log("📦 Webhook event:", event.event);

      const { data } = event;
      const reference = data.reference;
      const status = data.status;

      // 3️⃣ Handle transfer outcomes
      if (event.event === "transfer.success") {
        // ✅ Mark transaction as successful
        await supabase
          .from("transactions")
          .update({ status: "success", updated_at: new Date() })
          .eq("reference", reference);

        console.log("✅ Transfer success for:", reference);
      } else if (event.event === "transfer.failed") {
        // ❌ Refund the user if already debited
        const { data: tx } = await supabase
          .from("wallet_transactions")
          .select("user_id, amount")
          .eq("reference", reference)
          .single();

        if (tx) {
          await supabase.rpc("credit_wallet", {
            p_user_id: tx.user_id,
            p_amount: tx.amount,
          });
        }

        await supabase
          .from("wallet_transactions")
          .update({ status: "failed", updated_at: new Date() })
          .eq("reference", reference);

        console.log("Transfer failed & refunded:", reference);
      }

      res.sendStatus(200);
    } catch (err) {
      console.error("Webhook error:", err);
      res.sendStatus(500);
    }
  }
);

const PORT = process.env.PORT || 5001;
app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
