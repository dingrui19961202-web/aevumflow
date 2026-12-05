// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @notice Minimal EIP-3009 interface supported natively by tUSD8 on QDay Aevum Testnet.
/// @dev Interface pattern adapted from Aevum Starter Kit (MIT, PQA Labs).
interface IERC3009 {
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;
}

/// @title AevumFlowRouter
/// @notice End-to-end programmable tUSD8 payment rails for QDay Aevum (Shanghai EVM):
///         1. Multi-recipient Split-Invoices (standard ERC-20 + gasless EIP-3009)
///         2. Stateless HTTP 402 Pay-Per-Call Metered Receipts (standard + gasless EIP-3009)
///         3. Per-second Streaming Payroll / Subscriptions (standard + gasless EIP-3009)
/// @dev Every gasless entrypoint binds its EIP-3009 authorization nonce to all payment terms
///      (contract address, domain tag, recipient/order/schedule) so relayers cannot redirect
///      funds or tamper with amounts. Compiled strictly for evmVersion = "shanghai".
contract AevumFlowRouter is ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint16 public constant BPS_DENOMINATOR = 10_000;
    uint8 public constant MAX_SPLIT_RECIPIENTS = 8;

    IERC20 public immutable token;

    enum InvoiceStatus {
        None,
        Open,
        Paid,
        Canceled
    }

    struct Invoice {
        address creator;
        address payer;
        uint256 amount;
        uint64 createdAt;
        uint64 expiresAt;
        uint64 paidAt;
        InvoiceStatus status;
        string memo;
    }

    struct DirectPayment {
        address payer;
        address recipient;
        uint256 amount;
        uint64 paidAt;
        bool gasless;
    }

    struct Stream {
        address sender;
        address recipient;
        uint256 deposit;
        uint256 withdrawn;
        uint64 startTime;
        uint64 stopTime;
        bool cancelable;
        bool canceled;
    }

    mapping(bytes32 => Invoice) private _invoices;
    mapping(bytes32 => address[]) private _invoiceRecipients;
    mapping(bytes32 => uint16[]) private _invoiceBps;
    mapping(bytes32 => DirectPayment) private _directPayments;

    uint256 public nextStreamId = 1;
    mapping(uint256 => Stream) private _streams;

    // Aggregate telemetry for explorers / dashboards
    uint256 public totalInvoicesPaid;
    uint256 public totalDirectPayments;
    uint256 public totalVolumeSettled;

    event InvoiceCreated(
        bytes32 indexed invoiceId,
        address indexed creator,
        uint256 amount,
        uint64 expiresAt,
        uint8 recipientCount,
        string memo
    );
    event InvoiceCanceled(bytes32 indexed invoiceId, address indexed creator);
    event InvoicePaid(
        bytes32 indexed invoiceId,
        address indexed payer,
        uint256 amount,
        bool gasless
    );
    event SplitDisbursed(
        bytes32 indexed invoiceId,
        address indexed recipient,
        uint256 amount,
        uint16 bps
    );
    event DirectPaid(
        bytes32 indexed orderId,
        address indexed payer,
        address indexed recipient,
        uint256 amount,
        bool gasless,
        string resource
    );
    event StreamCreated(
        uint256 indexed streamId,
        address indexed sender,
        address indexed recipient,
        uint256 deposit,
        uint64 startTime,
        uint64 stopTime,
        bool cancelable,
        bool gasless
    );
    event StreamWithdrawn(
        uint256 indexed streamId,
        address indexed recipient,
        uint256 amount
    );
    event StreamCanceled(
        uint256 indexed streamId,
        address indexed sender,
        address indexed recipient,
        uint256 recipientAmount,
        uint256 senderRefund
    );

    error ZeroAddress();
    error ZeroAmount();
    error InvoiceAlreadyExists(bytes32 invoiceId);
    error InvoiceNotOpen(bytes32 invoiceId);
    error InvoiceExpired(bytes32 invoiceId);
    error NotInvoiceCreator();
    error InvalidSplits();
    error OrderAlreadyPaid(bytes32 orderId);
    error InvalidStreamSchedule();
    error StreamNotFound(uint256 streamId);
    error NotStreamRecipient();
    error NotStreamSender();
    error StreamNotCancelable();
    error StreamAlreadyCanceled();
    error NothingToWithdraw();

    constructor(IERC20 token_) {
        if (address(token_) == address(0)) revert ZeroAddress();
        token = token_;
    }

    // =========================================================================
    // 1. PROGRAMMABLE SPLIT-INVOICES (Standard + Gasless EIP-3009)
    // =========================================================================

    function createInvoice(
        bytes32 invoiceId,
        uint256 amount,
        uint64 expiresAt,
        address[] calldata recipients,
        uint16[] calldata bps,
        string calldata memo
    ) external {
        if (amount == 0) revert ZeroAmount();
        if (_invoices[invoiceId].status != InvoiceStatus.None) revert InvoiceAlreadyExists(invoiceId);
        if (expiresAt != 0 && expiresAt <= block.timestamp) revert InvoiceExpired(invoiceId);

        uint256 len = recipients.length;
        if (len == 0 || len > MAX_SPLIT_RECIPIENTS || len != bps.length) revert InvalidSplits();

        uint256 bpsSum = 0;
        for (uint256 i = 0; i < len; ++i) {
            if (recipients[i] == address(0) || bps[i] == 0) revert InvalidSplits();
            bpsSum += bps[i];
        }
        if (bpsSum != BPS_DENOMINATOR) revert InvalidSplits();

        _invoices[invoiceId] = Invoice({
            creator: msg.sender,
            payer: address(0),
            amount: amount,
            createdAt: uint64(block.timestamp),
            expiresAt: expiresAt,
            paidAt: 0,
            status: InvoiceStatus.Open,
            memo: memo
        });

        for (uint256 i = 0; i < len; ++i) {
            _invoiceRecipients[invoiceId].push(recipients[i]);
            _invoiceBps[invoiceId].push(bps[i]);
        }

        emit InvoiceCreated(invoiceId, msg.sender, amount, expiresAt, uint8(len), memo);
    }

    function cancelInvoice(bytes32 invoiceId) external {
        Invoice storage inv = _invoices[invoiceId];
        if (inv.status != InvoiceStatus.Open) revert InvoiceNotOpen(invoiceId);
        if (inv.creator != msg.sender) revert NotInvoiceCreator();

        inv.status = InvoiceStatus.Canceled;
        emit InvoiceCanceled(invoiceId, msg.sender);
    }

    /// @notice Standard ERC-20 approve + pay for an open split-invoice.
    function payInvoice(bytes32 invoiceId) external nonReentrant {
        uint256 amount = _markInvoicePaid(invoiceId, msg.sender, false);
        token.safeTransferFrom(msg.sender, address(this), amount);
        _disburseSplits(invoiceId, amount);
    }

    /// @notice Gasless EIP-3009 payment for an open split-invoice (payer needs 0 tQDAY).
    function payInvoiceWithAuthorization(
        bytes32 invoiceId,
        address from,
        uint256 validAfter,
        uint256 validBefore,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external nonReentrant {
        if (from == address(0)) revert ZeroAddress();
        uint256 amount = _markInvoicePaid(invoiceId, from, true);

        IERC3009(address(token)).receiveWithAuthorization(
            from,
            address(this),
            amount,
            validAfter,
            validBefore,
            invoiceAuthNonce(invoiceId),
            v,
            r,
            s
        );

        _disburseSplits(invoiceId, amount);
    }

    /// @notice Deterministic EIP-3009 nonce tying payer signature exclusively to this contract + invoiceId.
    function invoiceAuthNonce(bytes32 invoiceId) public view returns (bytes32) {
        return keccak256(abi.encode(address(this), "AEVUMFLOW_INVOICE", invoiceId));
    }

    function getInvoice(bytes32 invoiceId)
        external
        view
        returns (Invoice memory invoice, address[] memory recipients, uint16[] memory bps)
    {
        return (_invoices[invoiceId], _invoiceRecipients[invoiceId], _invoiceBps[invoiceId]);
    }

    function _markInvoicePaid(bytes32 invoiceId, address payer, bool gasless) private returns (uint256 amount) {
        Invoice storage inv = _invoices[invoiceId];
        if (inv.status != InvoiceStatus.Open) revert InvoiceNotOpen(invoiceId);
        if (inv.expiresAt != 0 && block.timestamp > inv.expiresAt) revert InvoiceExpired(invoiceId);

        inv.status = InvoiceStatus.Paid;
        inv.payer = payer;
        inv.paidAt = uint64(block.timestamp);
        amount = inv.amount;

        totalInvoicesPaid += 1;
        totalVolumeSettled += amount;

        emit InvoicePaid(invoiceId, payer, amount, gasless);
    }

    function _disburseSplits(bytes32 invoiceId, uint256 totalAmount) private {
        address[] storage recipients = _invoiceRecipients[invoiceId];
        uint16[] storage bps = _invoiceBps[invoiceId];
        uint256 len = recipients.length;
        uint256 distributed = 0;

        for (uint256 i = 0; i < len; ++i) {
            // Final recipient receives exact remainder so zero rounding dust is stranded in contract.
            uint256 share = (i == len - 1)
                ? (totalAmount - distributed)
                : (totalAmount * bps[i]) / BPS_DENOMINATOR;
            distributed += share;
            if (share > 0) {
                token.safeTransfer(recipients[i], share);
            }
            emit SplitDisbursed(invoiceId, recipients[i], share, bps[i]);
        }
    }

    // =========================================================================
    // 2. STATELESS HTTP 402 / DIRECT METERED PAYMENTS (Standard + Gasless EIP-3009)
    // =========================================================================

    function payDirect(
        bytes32 orderId,
        address recipient,
        uint256 amount,
        string calldata resource
    ) external nonReentrant {
        _recordDirect(orderId, msg.sender, recipient, amount, false, resource);
        token.safeTransferFrom(msg.sender, recipient, amount);
    }

    /// @notice Gasless EIP-3009 direct payment for HTTP 402 API metering & instant checkout.
    /// @dev Nonce binds (contract, orderId, recipient, amount) so relayers cannot tamper with destination or price.
    function payDirectWithAuthorization(
        bytes32 orderId,
        address from,
        address recipient,
        uint256 amount,
        uint256 validAfter,
        uint256 validBefore,
        uint8 v,
        bytes32 r,
        bytes32 s,
        string calldata resource
    ) external nonReentrant {
        _recordDirect(orderId, from, recipient, amount, true, resource);
        IERC3009(address(token)).receiveWithAuthorization(
            from,
            address(this),
            amount,
            validAfter,
            validBefore,
            directAuthNonce(orderId, recipient, amount),
            v,
            r,
            s
        );
        token.safeTransfer(recipient, amount);
    }

    function directAuthNonce(bytes32 orderId, address recipient, uint256 amount) public view returns (bytes32) {
        return keccak256(abi.encode(address(this), "AEVUMFLOW_DIRECT", orderId, recipient, amount));
    }

    function getDirectPayment(bytes32 orderId) external view returns (DirectPayment memory) {
        return _directPayments[orderId];
    }

    function isDirectOrderPaid(bytes32 orderId) external view returns (bool) {
        return _directPayments[orderId].payer != address(0);
    }

    function _recordDirect(
        bytes32 orderId,
        address payer,
        address recipient,
        uint256 amount,
        bool gasless,
        string calldata resource
    ) private {
        if (payer == address(0) || recipient == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        if (_directPayments[orderId].payer != address(0)) revert OrderAlreadyPaid(orderId);

        _directPayments[orderId] = DirectPayment({
            payer: payer,
            recipient: recipient,
            amount: amount,
            paidAt: uint64(block.timestamp),
            gasless: gasless
        });

        totalDirectPayments += 1;
        totalVolumeSettled += amount;

        emit DirectPaid(orderId, payer, recipient, amount, gasless, resource);
    }

    // =========================================================================
    // 3. PER-SECOND STREAMING tUSD8 PAYROLL / SUBSCRIPTIONS
    // =========================================================================

    function createStream(
        address recipient,
        uint256 deposit,
        uint64 startTime,
        uint64 stopTime,
        bool cancelable
    ) external nonReentrant returns (uint256 streamId) {
        streamId = _storeStream(msg.sender, recipient, deposit, startTime, stopTime, cancelable, false);
        token.safeTransferFrom(msg.sender, address(this), deposit);
    }

    /// @notice Gasless EIP-3009 stream funding (employer/subscriber signs off-chain, needs 0 tQDAY).
    function createStreamWithAuthorization(
        address sender,
        address recipient,
        uint256 deposit,
        uint64 startTime,
        uint64 stopTime,
        bool cancelable,
        bytes32 salt,
        uint256 validAfter,
        uint256 validBefore,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external nonReentrant returns (uint256 streamId) {
        streamId = _storeStream(sender, recipient, deposit, startTime, stopTime, cancelable, true);
        IERC3009(address(token)).receiveWithAuthorization(
            sender,
            address(this),
            deposit,
            validAfter,
            validBefore,
            streamAuthNonce(recipient, deposit, startTime, stopTime, cancelable, salt),
            v,
            r,
            s
        );
    }

    function streamAuthNonce(
        address recipient,
        uint256 deposit,
        uint64 startTime,
        uint64 stopTime,
        bool cancelable,
        bytes32 salt
    ) public view returns (bytes32) {
        return keccak256(
            abi.encode(address(this), "AEVUMFLOW_STREAM", recipient, deposit, startTime, stopTime, cancelable, salt)
        );
    }

    function getStream(uint256 streamId) external view returns (Stream memory) {
        return _streams[streamId];
    }

    function vestedAmount(uint256 streamId) public view returns (uint256) {
        Stream storage st = _streams[streamId];
        if (st.sender == address(0)) revert StreamNotFound(streamId);
        if (st.canceled) return st.withdrawn;
        if (block.timestamp <= st.startTime) return 0;
        if (block.timestamp >= st.stopTime) return st.deposit;

        uint256 elapsed = uint256(block.timestamp) - uint256(st.startTime);
        uint256 duration = uint256(st.stopTime) - uint256(st.startTime);
        return (st.deposit * elapsed) / duration;
    }

    function claimableAmount(uint256 streamId) public view returns (uint256) {
        Stream storage st = _streams[streamId];
        if (st.sender == address(0)) revert StreamNotFound(streamId);
        if (st.canceled) return 0;
        uint256 vested = vestedAmount(streamId);
        return vested > st.withdrawn ? vested - st.withdrawn : 0;
    }

    function withdrawFromStream(uint256 streamId) external nonReentrant returns (uint256 amount) {
        Stream storage st = _streams[streamId];
        if (st.sender == address(0)) revert StreamNotFound(streamId);
        if (msg.sender != st.recipient) revert NotStreamRecipient();
        if (st.canceled) revert StreamAlreadyCanceled();

        amount = claimableAmount(streamId);
        if (amount == 0) revert NothingToWithdraw();

        st.withdrawn += amount;
        totalVolumeSettled += amount;

        token.safeTransfer(st.recipient, amount);
        emit StreamWithdrawn(streamId, st.recipient, amount);
    }

    function cancelStream(uint256 streamId) external nonReentrant returns (uint256 recipientAmount, uint256 senderRefund) {
        Stream storage st = _streams[streamId];
        if (st.sender == address(0)) revert StreamNotFound(streamId);
        if (msg.sender != st.sender) revert NotStreamSender();
        if (!st.cancelable) revert StreamNotCancelable();
        if (st.canceled) revert StreamAlreadyCanceled();

        uint256 vested = vestedAmount(streamId);
        recipientAmount = vested > st.withdrawn ? vested - st.withdrawn : 0;
        senderRefund = st.deposit - vested;

        st.withdrawn = vested;
        st.canceled = true;

        if (recipientAmount > 0) {
            totalVolumeSettled += recipientAmount;
            token.safeTransfer(st.recipient, recipientAmount);
        }
        if (senderRefund > 0) {
            token.safeTransfer(st.sender, senderRefund);
        }

        emit StreamCanceled(streamId, st.sender, st.recipient, recipientAmount, senderRefund);
    }

    function _storeStream(
        address sender,
        address recipient,
        uint256 deposit,
        uint64 startTime,
        uint64 stopTime,
        bool cancelable,
        bool gasless
    ) private returns (uint256 streamId) {
        if (sender == address(0) || recipient == address(0)) revert ZeroAddress();
        if (deposit == 0) revert ZeroAmount();
        if (stopTime <= startTime) revert InvalidStreamSchedule();

        streamId = nextStreamId++;
        _streams[streamId] = Stream({
            sender: sender,
            recipient: recipient,
            deposit: deposit,
            withdrawn: 0,
            startTime: startTime,
            stopTime: stopTime,
            cancelable: cancelable,
            canceled: false
        });

        emit StreamCreated(streamId, sender, recipient, deposit, startTime, stopTime, cancelable, gasless);
    }
}
